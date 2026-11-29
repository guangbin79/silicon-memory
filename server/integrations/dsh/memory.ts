/**
 * silicon-memory — dsh 适配器（Req: F217 接线，探针真源 docs/probe/memory-hooks-dsh-pi.md）。
 *
 * 装载：cordis overlay `-insert` 源 TS 直载（与 ../opencode-agora/dsh-shim 同机制）——
 * 在 cordis.worker.yml 的 insert 列表加 `- id: silicon-memory, name: '<本文件路径>'`
 * （name 相对 yml 解析；node24 原生 ESM 直载共享面显式 .ts 相对导入）。
 * 依赖：零运行时依赖（fetch/AbortSignal）；记忆语义全部在 ../common/memory-client.ts。
 *
 * 接线（钩位＝探针实测，勿改押）：
 * - 召回注入：agent/pre-step waterfall（换入步消息批）。next() 先行再改其结果——
 *   实测 1 消息入、next() 后 2 消息出：本插件先注册先生效（外层），不调用 next()
 *   即否决内置行为（cordis waterfall 语义），返回替换批则会吞掉核心续体的
 *   runtime-context 消息；故组合序＝await next() → 注入其结果批。注入消息
 *   {kind:"silicon-memory", form:"recall"} 会随批持久进会话日志（step() 对非
 *   runtime-context 消息全量 session.append user/message），uid 集合去重防日志膨胀。
 * - 捕获：session/event 单流（user/message＋assistant/message＋tool/result 过滤，
 *   tool/call 只记 sid:callId→name 供白名单判定）——emit 同步面零 I/O，全部入队攒批；
 *   session/flush（parallel，宿主 awaited）为落盘窗口：顺序 drain（chat 哈希去重
 *   依赖顺序）＋整窗硬帽 1.4s（每项与剩余预算竞速，超帽项后台自行完成），余量
 *   留队待下窗（探针 §6④ 高频面禁逐帧 I/O）。
 * - 生命周期：agent/created（serial——throw＝拒建回滚，全程兜底）；source
 *   clear/compact 重置注入状态强制重召（对齐 opencode compaction 语义）。
 * - 红线：不押 system-prompt/assemble（complete-section 恢复坑，探针 §5②）；
 *   llm/stream 不订阅（async handler 炸回合，探针 §6①；捕获面 session/event 已全覆盖）。
 * - 轮次对齐：dsh turn＝用户回合/step＝LLM 调用——注入按步（持久化后集合不变
 *   即不重注），去重按会话。
 */
import {
  captureChat, captureRemember, captureToolResult, debugLog, injectTail, partsText,
  projectOf, recentUserText, recallBlock, reportInjection, resetSession, stateOf,
} from "../common/memory-client.ts"

export const name = "silicon-memory-dsh"
export const inject = ["agents", "tools"]

/** 注入消息 source：未知 kind 宿主 fall-through 呈现；form='recall'＝「自他会话日志
 *  提升的素材」——dsh-llm ContextForm 语义原生对位。捕获侧以此 kind 断自回流。 */
const RECALL_SOURCE = { kind: "silicon-memory", form: "recall" } as const

/** flush 窗口硬帽：略低于单请求 1.5s 预算——每项与剩余预算竞速，整窗绝不超此帽
 *  拖宿主 checkpoint（超帽项后台自行完成，数据不丢）。 */
const FLUSH_BUDGET_MS = 1400

let msgSeq = 0
function nextMsgId(): string {
  return `mem-${Date.now().toString(36)}-${(msgSeq++).toString(36)}`
}

export function apply(ctx: unknown): void {
  const c = ctx as { on: (ev: string, fn: (...args: unknown[]) => unknown) => void }
  const project = projectOf()
  /** 攒批队列：session/event 同步面只入队，session/flush 窗口顺序 drain。 */
  const queue: Array<() => Promise<void>> = []
  /** tool/call 的 sid:callId→name（tool/result 无工具名，经 callId 回查白名单；
   *  复合键防跨会话撞 callId；上限防长驻进程无界增长——评审环 R1）。 */
  const toolNames = new Map<string, string>()
  const TOOL_NAMES_CAP = 2000

  // 生命周期：clear/compact 后强制重召（serial 钩 throw＝拒建回滚——兜底必须）
  c.on("agent/created", (p: any) => {
    try {
      if (p?.source === "clear" || p?.source === "compact") resetSession(p?.agent?.id)
    } catch { /* fail-open */ }
  })

  // 召回注入：next() 先行（吞 next()＝否决内置行为），记忆面异常回落原决策
  c.on("agent/pre-step", async (p: any, next: () => Promise<any>) => {
    const res = await next()
    try {
      const query = recentUserText(Array.isArray(p?.messages) ? p.messages : [])
      if (!query) return res
      const sid = p?.agent?.id
      const st = stateOf(sid)
      const r = await recallBlock(query, project, st)
      if (r && res?.kind === "enter" && Array.isArray(res.messages)) {
        st.lastInjectHash = r.hash // 注入成功才落账：reject/空批不吞后续同集合注入（评审环 B-W2）
        injectTail(res.messages, r.block, { id: nextMsgId(), source: RECALL_SOURCE })
        reportInjection("dsh", "agent/pre-step", r, project, sid)
      }
      return res
    } catch (e) {
      debugLog(`pre-step fail-open: ${e instanceof Error ? e.message : String(e)}`)
      return res // fail-open：记忆面任何异常不劫持步决策
    }
  })

  // 捕获主流：emit 同步面——纯入队，零 I/O
  c.on("session/event", (session: any, ev: any) => {
    try {
      const data = ev?.data
      const sid = session?.header?.id
      const st = stateOf(sid)
      switch (ev?.type) {
        case "user/message": {
          // 自家注入消息回流断路（source.kind 判定，先于内容前缀闸）
          if (data?.source?.kind === RECALL_SOURCE.kind) return
          const text = partsText(data?.content)
          if (!text) return
          queue.push(() =>
            captureRemember(text, project, sid).then((handled) =>
              handled ? undefined : captureChat(text, st, project, sid)))
          return
        }
        case "assistant/message": {
          const text = partsText(data?.message?.content)
          if (!text) return
          queue.push(() => captureChat(text, st, project, sid))
          return
        }
        case "tool/call": {
          const callId = data?.callId
          if (callId == null || !data?.name) return
          if (toolNames.size >= TOOL_NAMES_CAP) {
            const oldest = toolNames.keys().next().value
            if (oldest !== undefined) toolNames.delete(oldest)
          }
          toolNames.set(`${sid}:${String(callId)}`, String(data.name))
          return
        }
        case "tool/result": {
          const msg = data?.message
          if (msg?.isError) return // 对齐 opencode：失败结果不捕获
          const callId = msg?.source?.callId ?? msg?.toolCallId
          const name = toolNames.get(`${sid}:${String(callId ?? "")}`)
          if (!name) return // 未见其 call 的结果（call 事件缺席）不入捕获
          const text = partsText(msg?.content)
          if (!text) return
          queue.push(() => captureToolResult(name, text, project, sid))
          return
        }
      }
    } catch { /* fail-open：捕获异常绝不逃逸 emit 同步面 */ }
  })

  // 落盘窗口：宿主 awaited（parallel）——顺序 drain 保 chat 哈希去重时序；
  // 每项与剩余预算竞速（timer unref 不阻宿主退出）：整窗硬帽 FLUSH_BUDGET_MS，
  // 超帽项后台自行完成（其 POST 自带 1.5s abort，不丢数据），余量留队待下窗
  // （flush 实测 13 次/回合组，窗口密集；评审环 A-F1——裸 while 帽可拖 2.9s）
  c.on("session/flush", async () => {
    try {
      const deadline = Date.now() + FLUSH_BUDGET_MS
      while (queue.length && Date.now() < deadline) {
        const f = queue.shift()
        if (!f) break
        await Promise.race([
          f(),
          new Promise<void>((r) => {
            const t = setTimeout(() => r(), Math.max(deadline - Date.now(), 1))
            t.unref?.()
          }),
        ])
      }
    } catch (e) {
      debugLog(`flush fail-open: ${e instanceof Error ? e.message : String(e)}`)
      // fail-open：flush 钩 throw 会打断宿主持久化检查点
    }
  })
}
