// pi 适配器接线测试（bun test）——事件载荷 fixture 形状基线＝探针报告
// docs/probe/memory-hooks-dsh-pi.md §2 已载形状（pi 1.7.0）＋原始 JSONL
// （/tmp/opencode/f217/pi-run）与 @earendil-works 包类型实测形状（报告截引未载的
// 内层字段）。
// 四象限锚：注入（before_agent_start 头＋context 重挂）/ 捕获（message_end＋turn_end
// 边干边落）/ uid 去重（回合级：查询不变不重发，块仍逐调用重挂——pi 注入不持久）/
// fail-open（不可达静默）。
// 跑法：cd server/integrations/pi && bun test（或仓根 bun test server/integrations/）
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import piAdapter from "./memory.ts"
import { stateOf } from "../common/memory-client.ts"

// ---------- 环境隔离：fetch 全走桩；项目域与工具白名单钉死可断言 ----------

const originalFetch = globalThis.fetch
const originalProject = process.env.MEMORY_PROJECT
const originalToolCapture = process.env.MEMORY_PLUGIN_TOOL_CAPTURE
const calls: Array<{ url: string; body: any }> = []

function stubFetch(handler: (url: string, body: any) => any) {
  globalThis.fetch = (async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : {}
    calls.push({ url: String(url), body })
    const data = handler(String(url), body)
    if (data === null) throw new Error("offline")
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any
}

/** fire-and-forget 捕获链结算（微任务＋一个事件循环拍）。 */
const settle = () => new Promise<void>((r) => setTimeout(() => r(), 10))

let sidSeq = 0
function freshSid(): string {
  sidSeq += 1
  return `01a22530-ca22-7077-bf8a-294aeb5db4c3-t${sidSeq}`
}

beforeEach(() => {
  calls.length = 0
  process.env.MEMORY_PROJECT = "fixture-proj"
  process.env.MEMORY_PLUGIN_TOOL_CAPTURE = "read"
})

afterAll(() => {
  globalThis.fetch = originalFetch
  if (originalProject === undefined) delete process.env.MEMORY_PROJECT
  else process.env.MEMORY_PROJECT = originalProject
  if (originalToolCapture === undefined) delete process.env.MEMORY_PLUGIN_TOOL_CAPTURE
  else process.env.MEMORY_PLUGIN_TOOL_CAPTURE = originalToolCapture
})

// ---------- mock pi 扩展面：捕获注册的 handler ----------

function mockPi() {
  const handlers: Record<string, (...args: any[]) => any> = {}
  const pi = { on: (ev: string, fn: (...args: any[]) => any) => { handlers[ev] = fn } }
  return { handlers, pi }
}

const ctxOf = (sid: string) => ({ sessionManager: { getSessionId: () => sid } })

// ---------- 探针实测形状 fixture（§2 截引逐字段） ----------

/** pi UserMessage：{role:"user", content:string|TextContent[], timestamp}。 */
function userMessage(text: string, timestamp = 1795920284332): any {
  return { role: "user", content: [{ type: "text", text }], timestamp }
}

/** pi AssistantMessage：{role:"assistant", content:[TextContent...], api/provider/model/usage/stopReason/timestamp...}。 */
function assistantMessage(text: string, timestamp = 1795920285721): any {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "glm-gptload",
    model: "glm-5.3",
    usage: { input: 10, output: 20 },
    stopReason: "stop",
    timestamp,
    responseId: "resp-1",
    rawStopReason: "stop",
    durationMs: 1389,
    thinkingLevel: "off",
  }
}

/** pi ToolResultMessage：{role:"toolResult", toolCallId, toolName, content, details, usage, isError, durationMs, timestamp}。 */
function toolResult(toolCallId: string, toolName: string, text: string, isError = false): any {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    details: undefined,
    usage: undefined,
    isError,
    durationMs: 1211,
    timestamp: 1795920285726,
  }
}

/** before_agent_start（UserEvent）：{messageType:"user", prompt, systemPromptOptions, systemPrompt}。 */
function beforeAgentStart(prompt: string, systemPrompt = "BASE-SYSTEM-PROMPT"): any {
  return {
    messageType: "user",
    prompt,
    images: undefined,
    type: "before_agent_start",
    systemPrompt,
    systemPromptOptions: {
      customPrompt: undefined,
      forceSystemPrompt: undefined,
      selectedTools: [{ name: "read" }],
      hiddenTools: [],
      toolSnippets: { read: "read a file", bash: "run bash" },
      toolGuidelines: { read: "guideline", bash: "guideline" },
    },
  }
}

/** context 事件：{type:"context", messages:AgentMessage[]}。 */
function contextEvent(messages: any[]): any {
  return { type: "context", messages }
}

/** turn_end（BoundaryState）：{type, turnIndex, message, toolResults, messageEntryId, toolResultEntryIds, outcome, entries, continue, context}。 */
function turnEnd(messages: any[], toolResults: any[], turnIndex = 0): any {
  return {
    type: "turn_end",
    turnIndex,
    message: messages[messages.length - 1],
    toolResults,
    messageEntryId: "87c7df5b",
    toolResultEntryIds: toolResults.map((t, i) => `entry-${i}`),
    outcome: "completed",
    entries: [],
    continue: false,
    context: { contextEntries: [0, 1, 2], contextMessages: [0, 1, 2, 3, 4, 5, 6] },
  }
}

// ---------- 注入象限 ----------

describe("注入：before_agent_start 回合级头＋context 逐调用重挂（双通道）", () => {
  test("头块拼进 systemPrompt；召回块经 context 以 user 消息追加末尾，原消息只增不删", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch((url, body) => {
      if (url.endsWith("/recall")) {
        return body.limit >= 20
          ? { hits: [
              { uid: "hp1", kind: "preference", content: "偏好：接口文案用中文", project: "fixture-proj" },
              { uid: "hd1", kind: "decision", content: "决策：fail-open 预算 1.5 秒", project: "fixture-proj" },
              { uid: "hf1", kind: "fact", content: "事实条目不进头块", project: "fixture-proj" },
            ] }
          : { hits: [{ uid: "u1", kind: "fact", content: "记忆事实内容甲", project: "fixture-proj" }] }
      }
      return {}
    })
    const ctx = ctxOf(sid)
    const round = await handlers["before_agent_start"](beforeAgentStart("先调用 read 工具读取 /work/task-env/README.txt 的内容（必须真实调用一次 read 工具，然后照内容写 note.txt 并总结）。"), ctx)
    // 头块通道：BASE + 冻结头块（top2 preference/decision；fact 与 thinking 不进）
    expect(round?.systemPrompt).toBeTypeOf("string")
    expect(round.systemPrompt.startsWith("BASE-SYSTEM-PROMPT")).toBe(true)
    expect(round.systemPrompt).toContain("偏好：接口文案用中文")
    expect(round.systemPrompt).toContain("决策：fail-open 预算 1.5 秒")
    expect(round.systemPrompt).not.toContain("事实条目不进头块")

    // 尾注通道：context 逐 LLM 调用重挂召回块（pi 注入不持久——见适配器文件头）
    const msgs = [userMessage("先调用 read 工具读取 /work/task-env/README.txt 的内容"), assistantMessage("好的，我先读取文件。")]
    const res = await handlers["context"](contextEvent(msgs), ctx)
    expect(res?.messages).toHaveLength(3) // 原两条全在（只增不删）＋注入
    expect(res.messages[0]).toBe(msgs[0]) // 原对象原位（引用不变）
    expect(res.messages[1]).toBe(msgs[1])
    const injected = res.messages[2]
    expect(injected.role).toBe("user")
    expect(typeof injected.timestamp).toBe("number")
    expect(injected.content[0].type).toBe("text")
    expect(injected.content[0].text).toContain("<semantic-memory>")
    expect(injected.content[0].text).toContain("记忆事实内容甲")

    // 遥测：harness=pi、hook=before_agent_start（回合级注入上报）
    expect(calls.some((c) => c.url.endsWith("/inject/report") && c.body.harness === "pi" && c.body.hook === "before_agent_start")).toBe(true)
  })

  test("畸形载荷（messages 缺席/非数组）＋已有缓存块 → undefined 原样透传（不整替对话——评审环 B-W1 回归锚）", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch((url, body) => (url.endsWith("/recall") ? { hits: body.limit >= 20 ? [] : [{ uid: "u1", kind: "fact", content: "块内容", project: "fixture-proj" }] } : {}))
    const ctx = ctxOf(sid)
    await handlers["before_agent_start"](beforeAgentStart("先缓存一个召回块的用户回合提问。"), ctx)
    const r1 = await handlers["context"](contextEvent([userMessage("先缓存一个召回块的用户回合提问。")]), ctx)
    expect(r1?.messages).toHaveLength(2) // 正常路径先确认缓存块在位
    expect(await handlers["context"]({ type: "context" }, ctx)).toBeUndefined()
    expect(await handlers["context"]({ type: "context", messages: "not-an-array" }, ctx)).toBeUndefined()
    expect(await handlers["context"]({ type: "context", messages: null }, ctx)).toBeUndefined()
  })

  test("回合前 context（无缓存块）→ undefined 原样透传", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch(() => ({ hits: [] }))
    const res = await handlers["context"](contextEvent([userMessage("尚未进入任何用户回合的消息")]), ctxOf(sid))
    expect(res).toBeUndefined()
  })

  test("注入消息 content 恒 part 数组（宿主 content.map 契约）", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch((url, body) => (url.endsWith("/recall") ? { hits: body.limit >= 20 ? [] : [{ uid: "u1", kind: "fact", content: "内容", project: "fixture-proj" }] } : {}))
    const ctx = ctxOf(sid)
    await handlers["before_agent_start"](beforeAgentStart("用户回合的提问文本，长度足够通过污染闸的检测。"), ctx)
    const res = await handlers["context"](contextEvent([userMessage("用户回合的提问文本，长度足够通过污染闸的检测。")]), ctx)
    const injected = res.messages[res.messages.length - 1]
    expect(Array.isArray(injected.content)).toBe(true)
    expect(injected.content[0].type).toBe("text")
  })
})

// ---------- uid 去重象限（pi：回合级——查询不变不重发，块仍逐调用重挂） ----------

describe("uid 去重（回合级）：同查询不重发 /recall；新集合换块重报", () => {
  test("同查询第二回合 → 零新增 /recall 与遥测；context 仍重挂同块（不持久语义）", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    const prompt = "第一回合的用户提问文本，长度足够触发召回路径。"
    stubFetch((url, body) => (url.endsWith("/recall")
      ? { hits: body.limit >= 20 ? [] : [{ uid: "u1", kind: "fact", content: "块内容一", project: "fixture-proj" }] }
      : {}))
    const ctx = ctxOf(sid)
    await handlers["before_agent_start"](beforeAgentStart(prompt), ctx)
    const recallCount1 = calls.filter((c) => c.url.endsWith("/recall")).length
    const reportCount1 = calls.filter((c) => c.url.endsWith("/inject/report")).length

    // 第二回合：同查询（缓存命中——不重发 /recall、不重报遥测）
    await handlers["before_agent_start"](beforeAgentStart(prompt), ctx)
    expect(calls.filter((c) => c.url.endsWith("/recall")).length).toBe(recallCount1)
    expect(calls.filter((c) => c.url.endsWith("/inject/report")).length).toBe(reportCount1)

    // 逐 LLM 调用仍重挂（两次 context 各得一块——喂当次请求；单 user 消息时
    // injectTail 落在它前面，多消息含 assistant 时落末尾——按前缀定位断言）
    const findBlock = (ms: any[]) => ms.find((m) => m?.content?.[0]?.text?.startsWith("<semantic-memory>"))
    const r1 = await handlers["context"](contextEvent([userMessage(prompt)]), ctx)
    const r2 = await handlers["context"](contextEvent([userMessage(prompt), assistantMessage("回答甲")]), ctx)
    expect(findBlock(r1.messages)?.content[0].text).toContain("块内容一")
    expect(findBlock(r2.messages)?.content[0].text).toContain("块内容一")
    expect(r1.messages).toHaveLength(2) // 单 user 批：块前置于用户消息
    expect(r1.messages[r1.messages.length - 1].content[0].text).toBe(prompt)
    expect(r2.messages).toHaveLength(3) // 含 assistant 批：块追加末尾
  })

  test("新查询新集合 → 换块重报遥测；同查询但集合不变 → 沿用旧块不重报", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    let tail: any[] = [{ uid: "u1", kind: "fact", content: "块内容甲", project: "fixture-proj" }]
    stubFetch((url, body) => (url.endsWith("/recall") ? { hits: body.limit >= 20 ? [] : tail } : {}))
    const ctx = ctxOf(sid)
    await handlers["before_agent_start"](beforeAgentStart("第一问的文本，长度足够触发召回。"), ctx)
    const reports1 = calls.filter((c) => c.url.endsWith("/inject/report")).length
    expect(reports1).toBe(1)

    // 新查询但集合不变（uid 同）：沿用旧块——不重报（块已在挂载循环里）
    await handlers["before_agent_start"](beforeAgentStart("第二问换了措辞，长度足够触发召回。"), ctx)
    expect(calls.filter((c) => c.url.endsWith("/inject/report")).length).toBe(reports1)

    // 新查询新集合：换块＋重报
    tail = [{ uid: "u2", kind: "fact", content: "块内容乙", project: "fixture-proj" }]
    await handlers["before_agent_start"](beforeAgentStart("第三问的文本，集合变了。"), ctx)
    expect(calls.filter((c) => c.url.endsWith("/inject/report")).length).toBe(reports1 + 1)
    const res = await handlers["context"](contextEvent([userMessage("第三问的文本，集合变了。")]), ctx)
    expect(res.messages.find((m: any) => m?.content?.[0]?.text?.startsWith("<semantic-memory>"))?.content[0].text).toContain("块内容乙")
  })

  test("session_start（reason=reload）→ 状态重置：context 停挂直至下回合重召", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch((url, body) => (url.endsWith("/recall") ? { hits: body.limit >= 20 ? [] : [{ uid: "u1", kind: "fact", content: "块", project: "fixture-proj" }] } : {}))
    const ctx = ctxOf(sid)
    const prompt = "重载前的用户提问文本，长度足够触发召回。"
    await handlers["before_agent_start"](beforeAgentStart(prompt), ctx)
    expect((await handlers["context"](contextEvent([userMessage(prompt)]), ctx)).messages).toHaveLength(2)

    handlers["session_start"]({ type: "session_start", reason: "reload" }, ctx)
    expect(stateOf(sid).block).toBeUndefined()
    const res = await handlers["context"](contextEvent([userMessage(prompt)]), ctx)
    expect(res).toBeUndefined()
  })
})

// ---------- 捕获象限（边干边落：fire-and-forget，禁攒会话尾） ----------

describe("捕获：message_end（user/assistant）＋turn_end（toolResults 全轮快照）", () => {
  test("user 显式 remember 直存；assistant 长文本 chat；system 消息不捕获", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch(() => ({}))
    const ctx = ctxOf(sid)
    handlers["message_end"]({ type: "message_end", message: { role: "system", content: "BASE-SYSTEM-PROMPT", sections: [], timestamp: 1795920284332, toolsAdded: [] } }, ctx)
    handlers["message_end"]({ type: "message_end", message: userMessage("记住：偏好 uv 包管理器，锁文件用 uv.lock") }, ctx)
    handlers["message_end"]({ type: "message_end", message: assistantMessage("助手的完整回答正文，长度必须超过四十个字符的门槛，才能通过 chat 语义捕获路径进入蒸馏队列。") }, ctx)
    await settle()
    const ingests = calls.filter((c) => c.url.endsWith("/ingest"))
    expect(ingests.map((c) => c.body.source)).toEqual(["remember", "chat"])
    expect(ingests[0].body.kind).toBe("preference")
    expect(ingests[0].body.content).toContain("偏好 uv 包管理器")
    expect(ingests[0].body.session_id).toBe(sid)
    expect(ingests[1].body.content).toContain("助手的完整回答正文")
  })

  test("turn_end 快照 toolResults：白名单内捕获（自带 toolName）；isError/名单外跳过", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch(() => ({}))
    const ctx = ctxOf(sid)
    handlers["turn_end"](turnEnd(
      [userMessage("读取文件并总结"), assistantMessage("总结如下")],
      [
        toolResult("86280c8f", "read", "README 的内容：这是被读取出来的文件正文。"),
        toolResult("86280c90", "read", "error: file not found", true),
        toolResult("86280c91", "bash", "stdout 输出内容（白名单外）"),
      ],
    ), ctx)
    await settle()
    const tools = calls.filter((c) => c.url.endsWith("/ingest") && c.body.source === "tool")
    expect(tools).toHaveLength(1)
    expect(tools[0].body.content).toContain("tool read produced:")
    expect(tools[0].body.tags).toContain("read")
    expect(tools[0].body.session_id).toBe(sid)
  })

  test("harness 横幅与短文本不捕获（六胞胎/最小长度闸）", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch(() => ({}))
    const ctx = ctxOf(sid)
    handlers["message_end"]({ type: "message_end", message: userMessage("Work finished with unreviewed changes. Review scope: src/**") }, ctx)
    handlers["message_end"]({ type: "message_end", message: userMessage("太短") }, ctx)
    await settle()
    expect(calls.filter((c) => c.url.endsWith("/ingest"))).toHaveLength(0)
  })
})

// ---------- fail-open 象限 ----------

describe("fail-open：服务不可达（fetch 全拒）静默，绝不炸宿主钩", () => {
  test("before_agent_start/context → undefined；message_end/turn_end 无异常零 POST", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch(() => null)
    const ctx = ctxOf(sid)
    const round = await handlers["before_agent_start"](beforeAgentStart("离线期的用户提问文本，长度足够触发召回。"), ctx)
    expect(round).toBeUndefined()
    const ctxRes = await handlers["context"](contextEvent([userMessage("离线期的用户提问文本，长度足够触发召回。")]), ctx)
    expect(ctxRes).toBeUndefined()
    // 捕获路径：handler 同步返回不炸（fire-and-forget POST 尝试失败被 post 兜底吞掉）
    expect(() => {
      handlers["message_end"]({ type: "message_end", message: userMessage("离线期用户消息内容足够长，验证捕获路径不炸且直投。") }, ctx)
      handlers["turn_end"](turnEnd([userMessage("q"), assistantMessage("a")], [toolResult("c1", "read", "离线期工具结果内容")]), ctx)
    }).not.toThrow()
    await settle() // 无 unhandled rejection（post 全 catch）
  })

  test("handler 内异常不逃逸（runner await 面）：context 载荷畸形 → undefined", async () => {
    const sid = freshSid()
    const { handlers, pi } = mockPi()
    piAdapter(pi)
    stubFetch(() => ({ hits: [] }))
    // messages getter 抛错——handler 兜底 catch
    const ev = { type: "context", get messages() { throw new Error("boom") } }
    const res = await handlers["context"](ev, ctxOf(sid))
    expect(res).toBeUndefined()
  })
})
