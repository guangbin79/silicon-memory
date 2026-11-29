/**
 * silicon-memory — pi 适配器（Req: F217 接线，探针真源 docs/probe/memory-hooks-dsh-pi.md）。
 *
 * 装载：PI_EXTENSIONS jiti 直载（与 ../opencode-agora/pi-shim 同机制，F194 桥退役
 * 口径）——`PI_EXTENSIONS=/path/to/this/file` （静态 import 显式 .ts 相对导入整链
 * jiti 转译装载）；default export 即扩展入口。零运行时依赖；记忆语义全部在
 * ../common/memory-client.ts。
 *
 * 接线（钩位＝探针实测，勿改押）：
 * - 召回注入（双通道，对齐 opencode 头块+尾注架构）：
 *   · before_agent_start（用户回合前）Result.systemPrompt＝回合级头——冻结头块
 *     （本域 preference/decision top2，每会话算一次字节冻结）拼在宿主当前
 *     systemPrompt 之后；头块通道专用，召回块不走此（避免双注同内容）。
 *   · context（每次 LLM 调用）Result.messages——召回块以 user 消息追加末尾。
 *     实测源码（pi-agent-core streamAssistantResponse）：transformContext 结果只喂
 *     当次请求、不写回会话态——注入不持久，故同回合逐调用重挂同一块（st.block
 *     回合级缓存），uid/query 去重＝查询不变不重发 /recall、集合不变沿用旧块。
 *     只增不删：pi 在 handler 返回后恢复宿主 prompt/tool state（restoreSystemMessages）。
 * - 捕获（边干边落禁攒会话尾——探针 §5②：session_shutdown 纯通知无 await 面，
 *   攒尾＝丢数据）：message_end（user→显式 remember/chat；assistant→chat）＋
 *   turn_end（全轮快照的 toolResults 白名单捕获，自带 toolName）。pi runner 对
 *   所有 handler await——捕获 POST 一律 fire-and-forget（void），绝不拖回合。
 * - 生命周期：session_start（reason 五值：startup/reload/new/resume/fork）——
 *   重置会话注入状态（reload/new 语义对齐 opencode compaction 重置）。
 * - 终态汇总：process.on("exit") 同步面（emit 全同步钩内安全；SIGTERM→
 *   process.exit 路径 exit 钩可达——探针实证）。纯 stderr 计数行，不做数据落盘
 *   （同步面无 fetch；数据已边干边落）。
 * - 轮次对齐：pi turn＝LLM 回合/agent_start＝用户回合——召回与去重按用户回合
 *   （before_agent_start 边），重挂按 LLM 调用（context 边）。
 * - 类型：本地面结构类型（只注本消费面，不 import pi 包运行时值）。
 */
import {
  buildHeadBlock, captureChat, captureRemember, captureToolResult, debugLog,
  injectTail, partsText, projectOf, recallForRound, reportInjection,
  resetSession, sanitizeQuery, stateOf,
} from "../common/memory-client.ts"

/** pi 扩展面本地面类型（探针消费面投影）。 */
type PiHandler = (event: any, ctx: any) => unknown
interface PiApi {
  on: (ev: string, fn: PiHandler) => unknown
}
interface PiCtx {
  sessionManager?: { getSessionId?: () => string | undefined }
}

/** exit 汇总钩全局只挂一次（测试可能多次装配 mock pi）。 */
let exitHookInstalled = false

export default function (pi: PiApi): void {
  const project = projectOf()
  const stats = { injections: 0, captures: 0, rounds: 0, turns: 0 }

  function sidOf(ctx: PiCtx): string {
    const sid = ctx?.sessionManager?.getSessionId?.()
    return sid ?? "default"
  }

  // 生命周期：会话启动/重载/切换——无条件重置注入状态（含 resume：安全向，
  // 代价一次重召回；reload/new 对齐 opencode compaction 重置语义）
  pi.on("session_start", (_ev: any, ctx: PiCtx) => {
    try {
      resetSession(sidOf(ctx))
    } catch { /* fail-open */ }
  })

  // 回合级：冻结头块（systemPrompt 回合级头）＋召回块（回合缓存，context 重挂）
  pi.on("before_agent_start", async (ev: any, ctx: PiCtx) => {
    try {
      const sid = sidOf(ctx)
      const st = stateOf(sid)
      stats.rounds += 1
      const q = sanitizeQuery(typeof ev?.prompt === "string" ? ev.prompt : "")
      // 头块与召回并行（各自 ≤1.5s fail-open 预算，不串行叠 3s）；
      // 无有效查询时头块延迟（undefined 不冻结，下个带查询的回合再算）
      const [head, r] = await Promise.all([
        st.head === undefined && q ? buildHeadBlock(q, project) : Promise.resolve(st.head),
        recallForRound(q, project, st),
      ])
      st.head = head // undefined=服务不可达（下回合重试）；""=冻结空；串=头块字节
      if (r) {
        stats.injections += 1
        reportInjection("pi", "before_agent_start", r, project, sid)
      }
      const header = typeof st.head === "string" && st.head ? `\n\n${st.head}` : ""
      if (header && typeof ev?.systemPrompt === "string") {
        return { systemPrompt: ev.systemPrompt + header }
      }
      return undefined
    } catch (e) {
      debugLog(`before_agent_start fail-open: ${e instanceof Error ? e.message : String(e)}`)
      return undefined // fail-open：回合照常启动
    }
  })

  // 逐 LLM 调用：重挂回合缓存块（不持久——见文件头；只增不删）
  pi.on("context", async (ev: any, ctx: PiCtx) => {
    try {
      // 畸形载荷（messages 缺席/非数组）必须原样透传：注入进空数组会以
      // {messages:[仅注入块]} 替换整轮对话（评审环 B-W1——防御分支方向修正）
      const msgs = ev?.messages
      if (!Array.isArray(msgs)) return undefined
      const st = stateOf(sidOf(ctx))
      if (typeof st.block !== "string" || !st.block) return undefined
      injectTail(msgs, st.block, { timestamp: Date.now() })
      return { messages: msgs }
    } catch {
      return undefined // fail-open：原对话原样透传
    }
  })

  // 消息级捕获：user（显式 remember 优先）/ assistant —— fire-and-forget
  pi.on("message_end", (ev: any, ctx: PiCtx) => {
    try {
      const msg = ev?.message
      if (!msg || (msg.role !== "user" && msg.role !== "assistant")) return
      const text = partsText(msg.content)
      if (!text) return
      const sid = sidOf(ctx)
      const st = stateOf(sid)
      stats.captures += 1
      if (msg.role === "user") {
        void captureRemember(text, project, sid).then((handled) => {
          if (!handled) return captureChat(text, st, project, sid)
        })
      } else {
        void captureChat(text, st, project, sid)
      }
    } catch { /* fail-open */ }
    return undefined
  })

  // 轮级捕获：全轮快照的 toolResults（自带 toolName）——白名单内才 POST
  pi.on("turn_end", (ev: any, ctx: PiCtx) => {
    try {
      stats.turns += 1
      const results = Array.isArray(ev?.toolResults) ? ev.toolResults : []
      if (!results.length) return
      const sid = sidOf(ctx)
      for (const tr of results) {
        if (tr?.isError) continue // 对齐 opencode：失败结果不捕获
        const name = typeof tr?.toolName === "string" ? tr.toolName : ""
        if (!name) continue
        const text = partsText(tr?.content)
        if (!text) continue
        stats.captures += 1
        void captureToolResult(name, text, project, sid)
      }
    } catch { /* fail-open */ }
    return undefined
  })

  // 终态汇总：同步面（SIGTERM→process.exit 路径 exit 钩可达，探针实证）——
  // 仅计数行落 stderr；数据捕获已边干边落，此处无 fetch 面
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.on("exit", () => {
      try {
        process.stderr.write(`[silicon-memory] ${JSON.stringify({ ev: "__summary__", ...stats })}\n`)
      } catch { /* 静默 */ }
    })
  }
}
