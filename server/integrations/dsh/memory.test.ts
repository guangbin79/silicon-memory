// dsh 适配器接线测试（bun test）——事件载荷 fixture 形状基线＝探针报告
// docs/probe/memory-hooks-dsh-pi.md §1 已载形状（dsh 0.2.2-rc.5）＋原始 JSONL
// （/tmp/opencode/f217/dsh-run）与 @deepseek-ai 包类型实测形状（报告截引未载的
// 内层 data 字段）。
// 四象限锚：注入（pre-step next() 组合）/ 捕获（session/event 攒批＋flush 落盘）/
// uid 去重（集合不变不重注——dsh 注入持久进日志）/ fail-open（不可达静默）。
// 跑法：cd server/integrations/dsh && bun test（或仓根 bun test server/integrations/）
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { apply } from "./memory.ts"
import { stateOf } from "../common/memory-client.ts"

// ---------- 环境隔离：fetch 全走桩；项目域与工具白名单钉死可断言 ----------
// 会话状态（stateOf）是模块级 Map——每测试独立 sid 防串扰。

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

let sidSeq = 0
function freshSid(): string {
  sidSeq += 1
  return `session-5fc6e51a-0246-457b-bbac-cb5f27e50d3d-t${sidSeq}`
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

// ---------- mock cordis ctx：捕获注册的监听器 ----------

function mockCtx() {
  const handlers: Record<string, (...args: any[]) => any> = {}
  return { handlers, ctx: { on: (ev: string, fn: (...args: any[]) => any) => { handlers[ev] = fn } } }
}

// ---------- 探针实测形状 fixture（§1 截引逐字段） ----------

function userMessage(text: string, source: any = { kind: "user" }): any {
  return { id: "m-" + text.length, role: "user", content: [{ type: "text", text }], source }
}

/** pre-step 载荷：{messages:[UserMessage], turn, step, signal, modelSelection, agent}。 */
function preStep(messages: any[], sid: string, turn = 1, step = 1): any {
  return {
    messages,
    turn,
    step,
    signal: {},
    modelSelection: { provider: "glm-gptload", model: "glm-5.3" },
    agent: { id: sid },
  }
}

/** 核心续体返回：{kind:"enter", messages:[...claimed, context]}——实测 1 入 2 出。 */
const nextResult = (claimed: any[]): any => ({
  kind: "enter",
  messages: [...claimed, userMessage("runtime context", { kind: "runtime-context" })],
})

const sessionOf = (sid: string): any => ({ header: { version: 4, id: sid, createdAt: 1795920285603, cwd: "/work/task-env", isSeeded: false } })

function sessionEvent(type: string, data: any, seq = 8): any {
  return { type, seq, time: 1795920285628, data }
}

const assistantMessage = (text: string): any => ({
  role: "assistant",
  id: "a-" + text.length,
  content: [{ type: "text", text }],
  source: { kind: "model", provider: "glm-gptload", model: "glm-5.3" },
})

const toolResultMessage = (callId: string, text: string, isError = false): any => ({
  role: "tool",
  id: "t-" + callId,
  toolCallId: callId,
  source: { kind: "tool", callId },
  content: [{ type: "text", text }],
  isError,
})

function hitsFor(...contents: string[]): any {
  return contents.map((c, i) => ({ uid: `u${i + 1}`, kind: "fact", content: c, project: "fixture-proj" }))
}

// ---------- 注入象限 ----------

describe("注入：agent/pre-step waterfall（next() 先行再改其结果批）", () => {
  test("召回命中 → 注入消息落在 runtime-context 前，next() 恰调一次，遥测上报 harness=dsh", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch((url) => (url.endsWith("/recall") ? { hits: hitsFor("偏好 uv 包管理器") } : {}))
    const claimed = [userMessage("怎么配置这个项目的构建")]
    let nextCalls = 0
    const res = await handlers["agent/pre-step"](preStep(claimed, sid), () => {
      nextCalls += 1
      return Promise.resolve(nextResult(claimed))
    })
    expect(nextCalls).toBe(1) // cordis：next() 双调即 throw——恰一次
    expect(res.kind).toBe("enter")
    expect(res.messages).toHaveLength(3) // [claimed, 注入, runtime-context]
    const injected = res.messages[1]
    expect(injected.role).toBe("user")
    expect(injected.source).toEqual({ kind: "silicon-memory", form: "recall" }) // ContextForm recall 语义
    expect(injected.content[0].type).toBe("text")
    expect(injected.content[0].text).toContain("<semantic-memory>")
    expect(injected.content[0].text).toContain("偏好 uv 包管理器")
    expect(typeof injected.id).toBe("string")
    expect(injected.id.startsWith("mem-")).toBe(true)
    // 遥测：/inject/report fire-and-forget（已发出）
    expect(calls.some((c) => c.url.endsWith("/inject/report") && c.body.harness === "dsh" && c.body.hook === "agent/pre-step")).toBe(true)
  })

  test("无查询（步进空消息批——实测 step2 messages._arr=0）→ 原决策透传", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: hitsFor("x") }))
    const res = await handlers["agent/pre-step"](preStep([], sid), () => Promise.resolve(nextResult([])))
    expect(res.messages).toHaveLength(1) // 只有 runtime-context，未注入
  })

  test("core 续体 kind=reject → 拒步决策原样透传（不向拒步批注入；不落去重账）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: hitsFor("x") }))
    const reject = { kind: "reject", reason: "blocked" }
    const res = await handlers["agent/pre-step"](preStep([userMessage("查询文本足够长的用户消息内容")], sid), () => Promise.resolve(reject))
    expect(res).toBe(reject)
  })

  test("reject 步不吞后续同集合注入（hash 仅注入后落账——评审环 B-W2 回归锚）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: hitsFor("记忆丁") }))
    const q = [userMessage("被拒步的用户提问文本足够长")]
    const reject = { kind: "reject", reason: "blocked" }
    await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(reject))
    // 步2：同集合 enter——仍注入（步1未把集合落为已注入）
    const r2 = await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(nextResult(q)))
    expect(r2.messages).toHaveLength(3)
  })

  test("首条命中即超预算 → 不注入空壳块（零条目装进预算返回空）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: [{ uid: "u-big", kind: "fact", content: "x".repeat(2100), project: "fixture-proj" }] }))
    const q = [userMessage("超预算命中的用户提问文本足够长")]
    const res = await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(nextResult(q)))
    expect(res.messages).toHaveLength(2) // 空壳块不注入
  })
})

// ---------- uid 去重象限 ----------

describe("uid 去重：dsh 注入持久进会话日志，集合不变不重注", () => {
  test("同 uid 集合下一步 → 返回 next() 原结果（无第二条注入）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: hitsFor("记忆甲") }))
    const claimed = [userMessage("第一次的用户提问文本内容")]
    const r1 = await handlers["agent/pre-step"](preStep(claimed, sid, 1, 1), () => Promise.resolve(nextResult(claimed)))
    expect(r1.messages).toHaveLength(3)
    const claimed2 = [userMessage("第二次的用户提问文本内容")]
    const r2 = await handlers["agent/pre-step"](preStep(claimed2, sid, 2, 1), () => Promise.resolve(nextResult(claimed2)))
    expect(r2.messages).toHaveLength(2) // 未重注：集合未变（会话日志已有第一块）
  })

  test("集合变化 → 重新注入", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    let uids = ["u1", "u2"]
    stubFetch(() => ({ hits: uids.map((u) => ({ uid: u, kind: "fact", content: `c-${u}`, project: "fixture-proj" })) }))
    const q1 = [userMessage("第一问用户文本足够长")]
    const r1 = await handlers["agent/pre-step"](preStep(q1, sid), () => Promise.resolve(nextResult(q1)))
    expect(r1.messages).toHaveLength(3)
    uids = ["u1", "u3"]
    const q2 = [userMessage("第二问用户文本足够长")]
    const r2 = await handlers["agent/pre-step"](preStep(q2, sid), () => Promise.resolve(nextResult(q2)))
    expect(r2.messages).toHaveLength(3) // 新集合 → 重注
  })

  test("agent/created source=clear → 状态重置强制重召重注", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: hitsFor("记忆乙") }))
    const q = [userMessage("用户提问文本足够长以触发召回")]
    await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(nextResult(q)))
    handlers["agent/created"]({ agent: { id: sid }, source: "clear", signal: {} })
    const r = await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(nextResult(q)))
    expect(r.messages).toHaveLength(3) // 重置后同集合也重注
    expect(stateOf(sid).lastInjectHash).not.toBe("")
  })

  test("agent/created source=startup → 不重置（穿透）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({ hits: hitsFor("记忆丙") }))
    const q = [userMessage("用户提问文本足够长以触发召回")]
    await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(nextResult(q)))
    handlers["agent/created"]({ agent: { id: sid }, source: "startup", signal: {} })
    const r = await handlers["agent/pre-step"](preStep(q, sid), () => Promise.resolve(nextResult(q)))
    expect(r.messages).toHaveLength(2) // 状态未重置：集合未变不重注
  })
})

// ---------- 捕获象限 ----------

describe("捕获：session/event 单流攒批，session/flush 落盘窗口 drain", () => {
  test("user/message（显式 remember）＋assistant/message＋tool 白名单 → flush 才落盘（攒批锚）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch((url) => (url.endsWith("/recall") ? { hits: [] } : {}))
    const session = sessionOf(sid)
    // user：显式 remember（REMEMBER_RE ≥10 字符）
    handlers["session/event"](session, sessionEvent("user/message", userMessage("记住：偏好 uv 包管理器，锁文件用 uv.lock")))
    // assistant：普通长文本
    handlers["session/event"](session, sessionEvent("assistant/message", {
      turn: 1, step: 1, message: assistantMessage("这是助手的回答正文，长度必须超过四十个字符的门槛，才能通过 chat 语义捕获路径进入蒸馏队列。"), stream: [], usage: { input: 10, output: 20 },
    }, 9))
    // tool：call 记名 + result 经 callId 回查白名单
    handlers["session/event"](session, sessionEvent("tool/call", { turn: 1, step: 2, callId: "call-1", name: "read", arguments: '{"path":"/work/task-env/README.txt"}' }, 21))
    handlers["session/event"](session, sessionEvent("tool/result", {
      turn: 1, step: 2, message: toolResultMessage("call-1", "README 的内容：这是被读取出来的文件正文。"), meta: { operation: "read", path: "/work/task-env/README.txt" },
    }, 22))
    expect(calls).toHaveLength(0) // 攒批锚：emit 同步面零 I/O

    await handlers["session/flush"](session)
    const ingests = calls.filter((c) => c.url.endsWith("/ingest"))
    const sources = ingests.map((c) => c.body.source)
    expect(sources).toContain("remember") // 直存 preference
    expect(sources).toContain("chat") // assistant 文本
    expect(sources).toContain("tool") // 白名单工具产物
    const remember = ingests.find((c) => c.body.source === "remember")!
    expect(remember.body.kind).toBe("preference")
    expect(remember.body.content).toContain("偏好 uv 包管理器")
    expect(remember.body.project).toBe("fixture-proj")
    expect(remember.body.session_id).toBe(sid)
    const tool = ingests.find((c) => c.body.source === "tool")!
    expect(tool.body.content).toContain("tool read produced:")
    expect(tool.body.tags).toContain("read")
    expect(tool.body.tags).toContain("tool-capture")
  })

  test("user/message 普通长文本 → chat 源入队（同内容哈希去重：两次事件一次落盘）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({}))
    const session = sessionOf(sid)
    const long = "这是一条足够长的用户消息，用来验证 chat 语义捕获路径会把文本投递到蒸馏队列。"
    handlers["session/event"](session, sessionEvent("user/message", userMessage(long)))
    handlers["session/event"](session, sessionEvent("user/message", userMessage(long)))
    await handlers["session/flush"](session)
    const chats = calls.filter((c) => c.url.endsWith("/ingest") && c.body.source === "chat")
    expect(chats).toHaveLength(1) // 同会话内容哈希去重
    expect(chats[0].body.content).toBe(long)
  })

  test("自家注入消息回流（source.kind=silicon-memory）→ 不入捕获队列（自反馈断路）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({}))
    handlers["session/event"](sessionOf(sid), sessionEvent("user/message", userMessage("<semantic-memory>\n历史数据\n</semantic-memory>", { kind: "silicon-memory", form: "recall" })))
    await handlers["session/flush"](sessionOf(sid))
    expect(calls.filter((c) => c.url.endsWith("/ingest"))).toHaveLength(0)
  })

  test("工具白名单外（bash 未列）与 isError 结果不捕获；call 缺席的 result 不捕获", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => ({}))
    const session = sessionOf(sid)
    handlers["session/event"](session, sessionEvent("tool/call", { turn: 1, step: 1, callId: "call-x", name: "bash", arguments: "{}" }, 21))
    handlers["session/event"](session, sessionEvent("tool/result", { turn: 1, step: 1, message: toolResultMessage("call-x", "stdout 输出内容") }, 22))
    handlers["session/event"](session, sessionEvent("tool/call", { turn: 1, step: 2, callId: "call-e", name: "read", arguments: "{}" }, 23))
    handlers["session/event"](session, sessionEvent("tool/result", { turn: 1, step: 2, message: toolResultMessage("call-e", "error: file not found", true) }, 24))
    handlers["session/event"](session, sessionEvent("tool/result", { turn: 1, step: 2, message: toolResultMessage("call-unknown", "无 call 事件的结果") }, 25))
    await handlers["session/flush"](session)
    expect(calls.filter((c) => c.url.endsWith("/ingest") && c.body.source === "tool")).toHaveLength(0)
  })
})

// ---------- fail-open 象限 ----------

describe("fail-open：服务不可达（fetch 全拒）静默，绝不炸宿主钩", () => {
  test("pre-step → 返回 next() 原决策；flush drain 经历失败 POST 尝试不抛（吞掉）", async () => {
    const sid = freshSid()
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    stubFetch(() => null) // 全 offline（fetch throw → post 兜底捕获 → null）
    const claimed = [userMessage("服务挂掉时的用户提问文本内容")]
    const res = await handlers["agent/pre-step"](preStep(claimed, sid), () => Promise.resolve(nextResult(claimed)))
    expect(res.kind).toBe("enter")
    expect(res.messages).toHaveLength(2) // 未注入
    // ≥40 长文本：真实入队 → flush drain 发起 POST 尝试（offline 被吞；此调用抛错即测试失败）
    handlers["session/event"](sessionOf(sid), sessionEvent("user/message", userMessage("离线期用户消息内容足够长，验证捕获入队后 flush 窗口 drain 经历失败 POST 尝试不炸。")))
    await handlers["session/flush"](sessionOf(sid))
    expect(res.kind).toBe("enter") // 钩后宿主决策不受影响（原对象引用未动）
  })

  test("agent/created 处理内异常不逃逸（serial 钩 throw＝拒建回滚）", () => {
    const { handlers, ctx } = mockCtx()
    apply(ctx)
    // agent.id getter 抛错——兜底 catch 吞掉
    const p = { agent: { get id() { throw new Error("boom") } }, source: "clear" }
    expect(() => handlers["agent/created"](p)).not.toThrow()
  })
})
