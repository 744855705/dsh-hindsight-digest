#!/usr/bin/env node
/**
 * Offline acceptance harness — no host, no network, no real bank.
 *
 *   node test/offline.mjs [--log <session.v4.jsonl.zstd>]
 *
 * The first block drives `flush()`/`apply()` with a fake agent, a fake fetch,
 * and a throwaway DSH_HOME, asserting the write contract (no backfill, empty
 * turns free, retry keeps one operation_id, 404 creates the bank, receipts
 * dropped). With `--log` it also renders a real session log and asserts the
 * content contract from the README.
 *
 * Exit code 0 = every check passed; 1 = at least one failed.
 */

import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { zstdDecompressSync } from "node:zlib"

import { isOptedIn, mappedBank } from "../src/official-gate.js"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.dirname(HERE)

const results = []

function check(condition, message) {
  if (!condition) throw new Error(message)
}

function equal(actual, expected, message) {
  const left = JSON.stringify(actual)
  const right = JSON.stringify(expected)
  if (left !== right) throw new Error(`${message}: expected ${right}, got ${left}`)
}

async function test(name, body) {
  try {
    await body()
    results.push({ name, ok: true })
    console.log(`ok   ${name}`)
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// fake host
// ---------------------------------------------------------------------------

const BOOT = Date.now()
const HOUR = 3600_000

function makeHome() {
  const home = mkdtempSync(path.join(tmpdir(), "digest-home-"))
  const cwd = mkdtempSync(path.join(tmpdir(), "digest-cwd-"))
  // Isolate every case from the real ~/.hindsight/coding-agent.json: the
  // official file is now part of this plugin's config resolution too.
  process.env.HINDSIGHT_CONFIG = path.join(home, "official-config.json")
  writeOfficialConfig(home, {
    apiUrl: "http://digest.invalid:39197",
    apiToken: "test-token-000000000000",
    bankIdTemplate: "dsh::{gitProject}",
    retainSessions: false,
  })
  return { home, cwd }
}

function officialConfigPath(home) {
  return path.join(home, "official-config.json")
}

function readOfficialConfig(home) {
  return JSON.parse(readFileSync(officialConfigPath(home), "utf8"))
}

function writeOfficialConfig(home, config) {
  writeFileSync(officialConfigPath(home), JSON.stringify(config))
}

function readState(home) {
  return JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
}

async function freshModule(home) {
  process.env.DSH_HOME = home
  return import(`${path.join(ROOT, "index.js")}?case=${Math.random().toString(36).slice(2)}`)
}

function userEvent(seq, text, time = BOOT + 1000) {
  return { type: "user/message", seq, time, data: { source: { kind: "user" }, content: [{ type: "text", text }] } }
}

function assistantEvent(seq, text, time = BOOT + 1000) {
  return { type: "assistant/message", seq, time, data: { message: { content: [{ type: "reasoning", text: "hidden" }, { type: "text", text }] } } }
}

function askCall(seq, callId, question) {
  return {
    type: "tool/call",
    seq,
    time: BOOT + 1000,
    data: { name: "ask_user_question", callId, arguments: JSON.stringify({ questions: [{ id: "q1", question }] }) },
  }
}

function askResult(seq, callId, answers) {
  return {
    type: "tool/result",
    seq,
    time: BOOT + 1000,
    data: { message: { source: { kind: "tool", callId }, content: [{ type: "text", text: JSON.stringify({ answers }) }] } },
  }
}

/** The URL a bank must be addressed by: the id is percent-encoded, as the API expects. */
function bankUrl(cwd, suffix = "") {
  const bank = `dsh::${path.basename(cwd)}`
  return `http://digest.invalid:39197/v1/default/banks/${encodeURIComponent(bank)}${suffix}`
}

function fakeAgent({ id, cwd, events, origin, inherited = 0 }) {
  return { id, session: { header: { id, cwd, origin }, inheritedEventCount: inherited, snapshotEvents: () => events } }
}

function jsonResponse(status, body = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  }
}

/** Replace globalThis.fetch and return the recorded calls. */
function stubFetch(handler) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined }
    calls.push(call)
    return handler(call, calls.length)
  }
  return calls
}

const realFetch = globalThis.fetch
const realConsole = { error: console.error, warn: console.warn }
let logs = []
function captureLogs() {
  logs = []
  console.error = (...args) => logs.push(args.join(" "))
  console.warn = (...args) => logs.push(args.join(" "))
}
function restoreAll() {
  globalThis.fetch = realFetch
  console.error = realConsole.error
  console.warn = realConsole.warn
}

// ---------------------------------------------------------------------------
// write contract
// ---------------------------------------------------------------------------

await test("session predating boot is never backfilled", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "old question", BOOT - HOUR),
    assistantEvent(1, "old answer", BOOT - HOUR),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-old", cwd, events }))
  equal(calls.length, 0, "HTTP calls")
  const state = JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
  equal(state.sessions["session-old"].seq, 1, "cursor")
  equal(state.sessions["session-old"].skippedBackfill, true, "skippedBackfill flag")
})

await test("a turn typed after boot is written even when the session opened before it", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  // The session's opening events can land milliseconds before the plugin module
  // is evaluated while the turn itself arrives after it. Only the history is
  // skipped; the turn is input this process saw and has to reach the bank.
  const live = Date.now() + 50
  const events = [
    { type: "permission/preset", seq: 0, time: BOOT - HOUR, data: {} },
    userEvent(1, "重启之后说的第一句", live),
    assistantEvent(2, "记下了。", live + 10),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-resumed", cwd, events }))
  equal(calls.length, 1, "HTTP calls")
  check(calls[0].body.items[0].content.includes("重启之后说的第一句"), "post-boot user text written")
  const state = JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
  equal(state.sessions["session-resumed"].seq, 2, "cursor")
  equal(state.sessions["session-resumed"].skippedBackfill, true, "skipped history is still flagged")
})

await test("new session appends one decision-layer document", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "记忆写入模式怎么定？"),
    { type: "tool/call", seq: 1, time: BOOT + 1000, data: { name: "bash", callId: "c1", arguments: "{}" } },
    { type: "tool/result", seq: 2, time: BOOT + 1000, data: { message: { source: { callId: "c1" }, content: [{ type: "text", text: "noise" }] } } },
    assistantEvent(3, "我的建议是只留决策层。"),
  ]
  const calls = stubFetch(() => jsonResponse(200, { operation_id: "op" }))
  await mod.flush(fakeAgent({ id: "session-new", cwd, events }))
  equal(calls.length, 1, "HTTP calls")
  const body = calls[0].body
  check(calls[0].method === "POST", "uses POST")
  equal(calls[0].url, bankUrl(cwd, "/memories"), "bank-scoped URL")
  equal(body.async, true, "async")
  check(typeof body.operation_id === "string" && body.operation_id.length === 36, "operation_id is a uuid")
  equal(body.items.length, 1, "one item")
  const item = body.items[0]
  equal(item.document_id, "conversation:session-new", "document_id")
  equal(item.update_mode, "append", "update_mode")
  equal(item.tags, ["source:conversation", "harness:dsh"], "tags")
  check(item.content.includes("## 用户") && item.content.includes("## 助手"), "sections present")
  check(!item.content.includes("noise"), "tool result excluded")
  const state = JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
  equal(state.sessions["session-new"].seq, 3, "cursor advanced to last event")
})

await test("a tool-only turn costs no request but advances the cursor", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "first question"),
    assistantEvent(1, "first answer"),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  const agent = fakeAgent({ id: "session-tools", cwd, events })
  await mod.flush(agent)
  equal(calls.length, 1, "first write")

  events.push(
    { type: "tool/call", seq: 2, time: BOOT + 2000, data: { name: "bash", callId: "c2", arguments: "{}" } },
    { type: "tool/result", seq: 3, time: BOOT + 2000, data: { message: { source: { callId: "c2" }, content: [{ type: "text", text: "noise" }] } } },
    assistantEvent(4, "only tools ran here", BOOT + 2000),
  )
  await mod.flush(agent)
  equal(calls.length, 1, "no request for a user-less batch")
  const state = JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
  equal(state.sessions["session-tools"].seq, 4, "cursor still advanced")
})

await test("receipts never enter memory", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "执行"),
    askCall(1, "call-auth", "①目标环境…②动作…③回滚…④回执…"),
    askResult(2, "call-auth", [{ id: "q1", selected: ["②-1 做这件事"], custom: "执行" }]),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-receipt", cwd, events }))
  equal(calls.length, 0, "no write for a receipt-only turn")
})

await test("a substantive ask is kept", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "记忆写入模式怎么定？"),
    askCall(1, "call-mode", "记忆写入模式怎么定？"),
    askResult(2, "call-mode", [{ id: "q1", selected: ["自定义：只写决策层"] }]),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-ask", cwd, events }))
  equal(calls.length, 1, "one write")
  const content = calls[0].body.items[0].content
  check(content.includes("## 问答"), "ask section present")
  check(content.includes("Q: 记忆写入模式怎么定？"), "question text present")
  check(content.includes("A: 自定义：只写决策层"), "answer text present")
})

await test("an ask answered by typing the receipt is dropped even with options selected", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "把这段视频截一下"),
    askCall(1, "call-auth", "①目标环境…②动作…③回滚…④回执…"),
    askResult(2, "call-auth", [{ id: "q1", selected: ["②-1 生成 clip.mp4"], custom: "执行" }]),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-auth", cwd, events }))
  const content = calls[0].body.items[0].content
  check(!content.includes("## 问答"), "authorisation ask must not enter memory")
  check(!content.includes("②-1"), "option label must not enter memory")
})

await test("a receipt line inside a longer user message is removed, the rest kept", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [
    userEvent(0, "执行\n但是记得分清楚图片提示词和视频提示词，别把机制搞混了"),
    assistantEvent(1, "明白。"),
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-mixed", cwd, events }))
  const content = calls[0].body.items[0].content
  check(content.includes("但是记得分清楚图片提示词和视频提示词"), "the real words are kept")
  check(!/^执行$/m.test(content), "the receipt line is gone")
})

await test("no tool output, reasoning, or injected context can reach memory", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const canary = "CANARY-OFFLINE-4c1f"
  const events = [
    { type: "user/message", seq: 0, time: BOOT + 1000, data: { source: { kind: "agent-instructions" }, content: [{ type: "text", text: canary }] } },
    userEvent(1, "真正的问题"),
    { type: "tool/call", seq: 2, time: BOOT + 1000, data: { name: "bash", callId: "c9", arguments: JSON.stringify({ canary }) } },
    { type: "tool/result", seq: 3, time: BOOT + 1000, data: { message: { source: { callId: "c9" }, content: [{ type: "text", text: canary }] } } },
    { type: "assistant/message", seq: 4, time: BOOT + 1000, data: { message: { content: [{ type: "reasoning", text: canary }, { type: "text", text: "真正的回答" }] } } },
  ]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-canary", cwd, events }))
  const content = calls[0].body.items[0].content
  check(!content.includes(canary), "a dropped block leaked")
  check(content.includes("真正的问题") && content.includes("真正的回答"), "the decision layer survived")
})

await test("a failed write is replayed with the same operation_id", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [userEvent(0, "会失败一次的问题"), assistantEvent(1, "会失败一次的回答")]
  let attempt = 0
  const calls = stubFetch(() => {
    attempt += 1
    if (attempt === 1) throw new Error("connection reset")
    return jsonResponse(200)
  })
  const agent = fakeAgent({ id: "session-retry", cwd, events })
  await mod.flush(agent)
  equal(calls.length, 1, "first attempt")
  let state = JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
  equal(state.sessions["session-retry"].seq, -1, "cursor not advanced after failure")
  check(Boolean(state.sessions["session-retry"].pending), "pending batch kept")

  await mod.flush(agent)
  equal(calls.length, 2, "retry happened")
  equal(calls[0].body.operation_id, calls[1].body.operation_id, "same operation_id on retry")
  equal(calls[0].body.items[0].content, calls[1].body.items[0].content, "same content on retry")
  state = JSON.parse(readFileSync(path.join(home, "hindsight-digest", "state.json"), "utf8"))
  equal(state.sessions["session-retry"].seq, 1, "cursor advanced after success")
  check(!state.sessions["session-retry"].pending, "pending cleared")

  await mod.flush(agent)
  equal(calls.length, 2, "no third request when nothing is new")
})

await test("a missing bank is created with an empty PUT and retried once", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [userEvent(0, "需要建 bank 的会话"), assistantEvent(1, "回答")]
  let posts = 0
  const calls = stubFetch((call) => {
    if (call.method === "PUT") return jsonResponse(200, {})
    posts += 1
    return posts === 1 ? jsonResponse(404, { detail: "bank not found" }) : jsonResponse(200, {})
  })
  await mod.flush(fakeAgent({ id: "session-404", cwd, events }))
  equal(calls.map((call) => call.method), ["POST", "PUT", "POST"], "request sequence")
  equal(calls[1].url, bankUrl(cwd), "PUT targets the bank")
  equal(calls[1].body, {}, "PUT body")
})

await test("the token never appears in logs", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  captureLogs()
  const events = [userEvent(0, "触发一次 500"), assistantEvent(1, "回答")]
  stubFetch(() => jsonResponse(500, { detail: "leaked test-token-000000000000 in body" }))
  await mod.flush(fakeAgent({ id: "session-500", cwd, events }))
  restoreAll()
  check(logs.length > 0, "an error was logged")
  for (const line of logs) check(!line.includes("test-token-000000000000"), `token leaked: ${line}`)
})

await test("apply() tolerates a broken host and never throws", async () => {
  const { home } = makeHome()
  const mod = await freshModule(home)
  const handlers = new Map()
  const ctx = { on: (event, listener) => { handlers.set(event, listener) } }
  mod.apply(ctx)
  check(handlers.has("agent/turn-stopping"), "turn-stopping wired")
  check(handlers.has("agent/disposed"), "disposed wired")
  stubFetch(() => jsonResponse(200))
  await handlers.get("agent/turn-stopping")({ agent: undefined })
  await handlers.get("agent/turn-stopping")({ agent: { session: null } })
  await handlers.get("agent/disposed")({ agent: { session: { header: {} } } })
  check(true, "reached here without throwing")
  mod.apply({})
})

await test("a subagent session is ignored", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  const events = [userEvent(0, "子智能体的任务"), assistantEvent(1, "子智能体的回答")]
  await mod.flush(fakeAgent({ id: "session-child", cwd, events, origin: "subagent" }))
  equal(calls.length, 0, "no write for a subagent")
})

// ---------------------------------------------------------------------------
// host contract and configuration parity (0.3.2)
// ---------------------------------------------------------------------------

await test("readEvents is preferred over the deprecated snapshotEvents", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [userEvent(0, "新读取路径"), assistantEvent(1, "回答")]
  let snapshotCalls = 0
  const agent = {
    id: "session-read",
    session: {
      header: { id: "session-read", cwd },
      inheritedEventCount: 0,
      readEvents: async () => events,
      snapshotEvents: () => {
        snapshotCalls += 1
        return events
      },
    },
  }
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(agent)
  equal(calls.length, 1, "one write")
  equal(snapshotCalls, 0, "the deprecated reader was not used")
})

await test("flush accepts a Session, not only an agent", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [userEvent(0, "直接给 session"), assistantEvent(1, "回答")]
  const session = {
    header: { id: "session-direct", cwd },
    inheritedEventCount: 0,
    snapshotEvents: () => events,
  }
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(session)
  equal(calls.length, 1, "one write")
  check(calls[0].body.items[0].content.includes("直接给 session"), "content from the session")
})

await test("apply() flushes a turn/end that no turn-stopping saw", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const handlers = new Map()
  mod.apply({ on: (event, listener) => { handlers.set(event, listener) } })
  check(handlers.has("session/event"), "session/event wired")
  check(!("inject" in mod), "no inject export")

  const events = [userEvent(0, "被中断的一轮"), assistantEvent(1, "中断前的回答")]
  const agent = fakeAgent({ id: "session-interrupted", cwd, events })
  const calls = stubFetch(() => jsonResponse(200))

  await handlers.get("session/event")(agent.session, { type: "user/message" })
  equal(calls.length, 0, "an ordinary event writes nothing")

  handlers.get("session/event")(agent.session, { type: "turn/end" })
  for (let spin = 0; spin < 50 && calls.length === 0; spin += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  equal(calls.length, 1, "turn/end flushed the tail")
  check(calls[0].body.items[0].content.includes("被中断的一轮"), "the interrupted turn is in memory")
})

await test("bankIdTemplate fills every placeholder the official plugin knows", async () => {
  const { home, cwd } = makeHome()
  writeOfficialConfig(home, {
    ...readOfficialConfig(home),
    bankIdTemplate: "dsh::{project}|{gitProject}|{harness}|{channel}|{user}|{nope}",
  })
  delete process.env.HINDSIGHT_CHANNEL_ID
  delete process.env.HINDSIGHT_USER_ID
  const mod = await freshModule(home)
  const events = [userEvent(0, "占位符"), assistantEvent(1, "回答")]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-template", cwd, events }))
  const name = path.basename(cwd)
  const bank = `dsh::${name}|${name}|dsh|default|anonymous|unknown`
  equal(calls[0].url, `http://digest.invalid:39197/v1/default/banks/${encodeURIComponent(bank)}/memories`, "bank id")
})

await test("the environment supplies the server when the config files do not", async () => {
  const { home, cwd } = makeHome()
  const upstream = path.join(home, "upstream.json")
  writeFileSync(upstream, "{}")
  process.env.HINDSIGHT_CONFIG = upstream
  process.env.HINDSIGHT_API_URL = "http://env.invalid:39197"
  process.env.HINDSIGHT_API_TOKEN = "env-token-000000000000"
  try {
    const mod = await freshModule(home)
    const calls = stubFetch(() => jsonResponse(200))
    await mod.flush(fakeAgent({ id: "session-env", cwd, events: [userEvent(0, "环境变量"), assistantEvent(1, "回答")] }))
    equal(calls.length, 1, "one write")
    check(String(calls[0].url).startsWith("http://env.invalid:39197/"), "environment server used")
  } finally {
    delete process.env.HINDSIGHT_CONFIG
    delete process.env.HINDSIGHT_API_URL
    delete process.env.HINDSIGHT_API_TOKEN
  }
})

await test("the shared file wins over the environment, as it does upstream", async () => {
  const { home, cwd } = makeHome()
  const upstream = path.join(home, "upstream.json")
  writeFileSync(upstream, JSON.stringify({ apiUrl: "http://file.invalid:39197" }))
  process.env.HINDSIGHT_CONFIG = upstream
  process.env.HINDSIGHT_API_URL = "http://env.invalid:39197"
  process.env.HINDSIGHT_API_TOKEN = "env-token-000000000000"
  try {
    const mod = await freshModule(home)
    const calls = stubFetch(() => jsonResponse(200))
    await mod.flush(fakeAgent({ id: "session-file-wins", cwd, events: [userEvent(0, "文件优先"), assistantEvent(1, "回答")] }))
    equal(calls.length, 1, "one write")
    check(String(calls[0].url).startsWith("http://file.invalid:39197/"), "the file won")
  } finally {
    delete process.env.HINDSIGHT_CONFIG
    delete process.env.HINDSIGHT_API_URL
    delete process.env.HINDSIGHT_API_TOKEN
  }
})

await test("resolveWorktrees: false keeps the plain directory name", async () => {
  const { home } = makeHome()
  const repo = mkdtempSync(path.join(tmpdir(), "digest-wt-"))
  const sub = path.join(repo, "pkg")
  mkdirSync(sub)
  execFileSync("git", ["init", "-q", repo], { stdio: "ignore" })
  const mod = await freshModule(home)
  equal(mod.bankFor(sub, mod.resolveConfig()), `dsh::${path.basename(repo)}`, "worktree folded by default")
  writeOfficialConfig(home, { ...readOfficialConfig(home), resolveWorktrees: false })
  equal(mod.bankFor(sub, mod.resolveConfig()), "dsh::pkg", "plain directory name when folding is off")
})

await test("a re-enabled official write-back is reported once", async () => {
  const { home, cwd } = makeHome()
  const upstream = path.join(home, "upstream.json")
  writeFileSync(upstream, JSON.stringify({ ...readOfficialConfig(home), retainSessions: true }))
  process.env.HINDSIGHT_CONFIG = upstream
  try {
    const mod = await freshModule(home)
    captureLogs()
    const calls = stubFetch(() => jsonResponse(200))
    const agent = fakeAgent({ id: "session-upstream", cwd, events: [userEvent(0, "上游开着"), assistantEvent(1, "回答")] })
    await mod.flush(agent)
    await mod.flush(agent)
    restoreAll()
    equal(calls.length, 1, "the write still happened")
    equal(logs.filter((line) => line.includes("retainSessions")).length, 1, "warned exactly once")
    check(Boolean(readState(home).upstreamRetain), "state records the warning")
  } finally {
    delete process.env.HINDSIGHT_CONFIG
    restoreAll()
  }
})

// ---------------------------------------------------------------------------
// immediate write (0.3.0)
// ---------------------------------------------------------------------------

await test("a turn boundary writes immediately and schedules no timer", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const handlers = new Map()
  mod.apply({ on: (event, listener) => { handlers.set(event, listener) } })
  const events = [userEvent(0, "立即写的问题"), assistantEvent(1, "立即写的回答")]
  const calls = stubFetch(() => jsonResponse(200))

  const realSetTimeout = globalThis.setTimeout
  let timers = 0
  globalThis.setTimeout = (...args) => {
    timers += 1
    return realSetTimeout(...args)
  }
  try {
    await handlers.get("agent/turn-stopping")({ agent: fakeAgent({ id: "session-immediate", cwd, events }) })
  } finally {
    globalThis.setTimeout = realSetTimeout
  }

  equal(calls.length, 1, "one POST at the boundary")
  equal(timers, 0, "no timer was scheduled")
  equal(mod.resolveConfig().flushIntervalMinutes, undefined, "the interval knob is gone")
  equal(readState(home).sessions["session-immediate"].writes, 1, "one write recorded")
})

await test("a second turn during an in-flight POST is not dropped", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [userEvent(0, "第一轮问题"), assistantEvent(1, "第一轮回答")]
  const agent = fakeAgent({ id: "session-overlap", cwd, events })

  const calls = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined })
    if (calls.length === 1) await gate
    return jsonResponse(200)
  }

  const first = mod.flush(agent)
  await new Promise((resolve) => setImmediate(resolve))
  equal(calls.length, 1, "the first POST started")
  events.push(userEvent(2, "第二轮问题"), assistantEvent(3, "第二轮回答"))
  const second = mod.flush(agent)
  check(second === first, "the second boundary joins the running pass")
  release()
  await Promise.all([first, second])

  equal(calls.length, 2, "each turn got its own POST")
  check(calls[0].body.items[0].content.includes("第一轮问题"), "first turn present")
  check(calls[1].body.items[0].content.includes("第二轮问题"), "second turn present")
  check(!calls[1].body.items[0].content.includes("第一轮问题"), "the second POST carries only the new turn")
  equal(readState(home).sessions["session-overlap"].seq, 3, "cursor covers both turns")
  equal(readState(home).sessions["session-overlap"].writes, 2, "two writes recorded")
})

await test("agent/disposed writes the tail that arrived after the last boundary", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const handlers = new Map()
  mod.apply({ on: (event, listener) => { handlers.set(event, listener) } })
  const events = [userEvent(0, "第一轮"), assistantEvent(1, "第一答")]
  const agent = fakeAgent({ id: "session-tail", cwd, events })
  const calls = stubFetch(() => jsonResponse(200))

  await handlers.get("agent/turn-stopping")({ agent })
  equal(calls.length, 1, "the turn was written")
  events.push(userEvent(2, "第二轮"), assistantEvent(3, "第二答"))
  await handlers.get("agent/disposed")({ agent })
  equal(calls.length, 2, "the tail was written on disposal")
  check(calls[1].body.items[0].content.includes("第二轮"), "tail content present")
})

await test("flushIntervalMinutes is ignored with a single warning", async () => {
  const { home } = makeHome()
  writeOfficialConfig(home, { ...readOfficialConfig(home), flushIntervalMinutes: 5 })
  const mod = await freshModule(home)
  captureLogs()
  equal(mod.resolveConfig().flushIntervalMinutes, undefined, "the knob is gone")
  mod.resolveConfig()
  restoreAll()
  equal(logs.filter((line) => line.includes("flushIntervalMinutes")).length, 1, "warned exactly once")
})

// ---------------------------------------------------------------------------
// branch tag and orphan replay (0.3.1)
// ---------------------------------------------------------------------------

await test("a git checkout stamps branch:<name> on the item", async () => {
  const { home } = makeHome()
  const repo = mkdtempSync(path.join(tmpdir(), "digest-repo-"))
  execFileSync("git", ["init", "-q", "-b", "feature/x"], { cwd: repo, stdio: "ignore" })
  const mod = await freshModule(home)
  const events = [userEvent(0, "分支上的问题"), assistantEvent(1, "分支上的回答")]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-branch", cwd: repo, events }))
  equal(calls.length, 1, "one write")
  equal(calls[0].body.items[0].tags,
    ["source:conversation", "harness:dsh", "branch:feature/x"],
    "branch tag on the item")
  equal(mod.branchFor(repo), "feature/x", "resolver agrees")
})

await test("a directory outside git carries no branch tag", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  const events = [userEvent(0, "非 git 目录的问题"), assistantEvent(1, "回答")]
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-nogit", cwd, events }))
  equal(calls.length, 1, "one write")
  equal(calls[0].body.items[0].tags, ["source:conversation", "harness:dsh"], "no branch tag")
  equal(mod.branchFor(cwd), undefined, "resolver returns undefined")
})

await test("another session's write replays a dead session's pending", async () => {
  const { home, cwd } = makeHome()
  const mod = await freshModule(home)
  let failNext = true
  const calls = stubFetch(() => {
    if (failNext) {
      failNext = false
      throw new Error("connection reset")
    }
    return jsonResponse(200)
  })

  const dead = fakeAgent({ id: "session-dead", cwd, events: [userEvent(0, "死者的问题"), assistantEvent(1, "死者的回答")] })
  await mod.flush(dead)
  equal(calls.length, 1, "the dead session failed")
  const afterFailure = readState(home)
  check(Boolean(afterFailure.sessions["session-dead"].pending), "pending kept")
  equal(afterFailure.sessions["session-dead"].bank, `dsh::${path.basename(cwd)}`, "bank recorded on the record")

  const live = fakeAgent({ id: "session-live", cwd, events: [userEvent(0, "活着的问题"), assistantEvent(1, "活着的回答")] })
  await mod.flush(live)
  equal(calls.length, 3, "live write plus the dead session's replay")
  equal(calls[2].body.operation_id, calls[0].body.operation_id, "same operation_id as the failed attempt")
  equal(calls[2].body.items[0].document_id, "conversation:session-dead", "replays the dead session's document")
  const state = readState(home)
  equal(state.sessions["session-dead"].writes, 1, "replay counted as a write")
  check(!state.sessions["session-dead"].pending, "pending cleared")

  await mod.replayOrphans("session-live")
  equal(calls.length, 3, "a second sweep sends nothing")
})

await test("startup replays a pending left by the previous process", async () => {
  const { home, cwd } = makeHome()
  const bank = `dsh::${path.basename(cwd)}`
  const pending = {
    fromSeq: 0,
    toSeq: 1,
    operationId: "11111111-1111-5111-8111-111111111111",
    item: {
      content: "## 用户\n\n上一进程留下的",
      document_id: "conversation:session-previous",
      update_mode: "append",
      timestamp: "2026-11-01T00:00:00.000Z",
      tags: ["source:conversation", "harness:dsh"],
    },
  }
  mkdirSync(path.join(home, "hindsight-digest"), { recursive: true })
  writeFileSync(path.join(home, "hindsight-digest", "state.json"), JSON.stringify({
    version: 2,
    sessions: { "session-previous": { seq: -1, bank, pending } },
  }))
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  mod.apply({ on: () => {} })
  // The POST is recorded before the record is rewritten, so poll for both.
  for (let spin = 0; spin < 50; spin += 1) {
    const settled = calls.length > 0 && !readState(home).sessions["session-previous"].pending
    if (settled) break
    await new Promise((resolve) => setImmediate(resolve))
  }
  equal(calls.length, 1, "startup replay happened")
  equal(calls[0].body.operation_id, pending.operationId, "same operation_id")
  check(!readState(home).sessions["session-previous"].pending, "pending cleared")
})

// ---------------------------------------------------------------------------
// opt-in whitelist (copied official gate)
// ---------------------------------------------------------------------------

await test("optInOnly uploads inside optInPaths and stays inert outside", async () => {
  const { home, cwd } = makeHome()
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [cwd] })
  const outside = mkdtempSync(path.join(tmpdir(), "digest-outside-"))
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-in", cwd, events: [userEvent(0, "白名单内"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "inside the whitelist writes")
  check(calls[0].body.items[0].content.includes("白名单内"), "inside content written")

  await mod.flush(fakeAgent({ id: "session-out", cwd: outside, events: [userEvent(0, "白名单外"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "outside makes no HTTP request at all (no POST, no bank PUT)")
  const state = readState(home)
  equal(state.sessions["session-out"].seq, 1, "outside cursor still advances")
  equal(state.sessions["session-out"].writes, 0, "outside recorded no write")
  equal(state.sessions["session-out"].cwd, outside, "outside record keeps cwd for replay gating")
})

await test("optInPaths matches prefixes on directory boundaries only", async () => {
  const { home } = makeHome()
  const base = mkdtempSync(path.join(tmpdir(), "digest-prefix-"))
  const allowed = path.join(base, "work", "foo")
  const sibling = path.join(base, "work", "foobar")
  const child = path.join(allowed, "sub")
  mkdirSync(child, { recursive: true })
  mkdirSync(sibling, { recursive: true })
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [allowed] })
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-child", cwd: child, events: [userEvent(0, "子目录"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "a subdirectory is inside the prefix")
  await mod.flush(fakeAgent({ id: "session-sibling", cwd: sibling, events: [userEvent(0, "兄弟目录"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "a sibling sharing the string prefix is outside")
  check(isOptedIn({ optInOnly: false, optInPaths: [] }, sibling), "the gate is open everywhere without optInOnly")
})

await test("optInPaths expands ~ against the home directory", async () => {
  const homeRelative = path.relative(homedir(), ROOT)
  if (homeRelative.startsWith("..") || path.isAbsolute(homeRelative)) {
    console.log("     (skipped: repo is not under the home directory)")
    return
  }
  const config = { optInOnly: true, optInPaths: [`~${path.sep}${homeRelative}`], resolveWorktrees: false }
  check(isOptedIn(config, ROOT), "~ path approves the workspace")
  check(!isOptedIn(config, mkdtempSync(path.join(tmpdir(), "digest-tilde-out-"))), "a directory outside the prefix is rejected")
  equal(mappedBank({ mapPathToBank: { [`~${path.sep}${homeRelative}`]: "team::tilde" }, resolveWorktrees: false }, ROOT), "team::tilde", "mapping keys expand ~ too")
})

await test("HINDSIGHT_OPT_IN_ONLY and HINDSIGHT_OPT_IN_PATHS drive the gate", async () => {
  const { home } = makeHome()
  const allowed = mkdtempSync(path.join(tmpdir(), "digest-env-in-"))
  const outside = mkdtempSync(path.join(tmpdir(), "digest-env-out-"))
  process.env.HINDSIGHT_OPT_IN_ONLY = "true"
  process.env.HINDSIGHT_OPT_IN_PATHS = `${allowed}, ${path.join(allowed, "nested")}`
  try {
    const mod = await freshModule(home)
    const config = mod.resolveConfig()
    equal(config.optInOnly, true, "env opt-in switch")
    equal(config.optInPaths, [allowed, path.join(allowed, "nested")], "env list parsed like upstream")
    const calls = stubFetch(() => jsonResponse(200))
    await mod.flush(fakeAgent({ id: "session-env-in", cwd: allowed, events: [userEvent(0, "环境白名单内"), assistantEvent(1, "回答")] }))
    equal(calls.length, 1, "inside env whitelist writes")
    await mod.flush(fakeAgent({ id: "session-env-out", cwd: outside, events: [userEvent(0, "环境白名单外"), assistantEvent(1, "回答")] }))
    equal(calls.length, 1, "outside env whitelist makes no request")
  } finally {
    delete process.env.HINDSIGHT_OPT_IN_ONLY
    delete process.env.HINDSIGHT_OPT_IN_PATHS
  }
})

await test("harnesses.dsh layer wins over the shared file for the whitelist", async () => {
  const { home, cwd } = makeHome()
  const outside = mkdtempSync(path.join(tmpdir(), "digest-harness-out-"))
  writeOfficialConfig(home, {
    ...readOfficialConfig(home),
    optInOnly: true,
    optInPaths: [outside],
    harnesses: { dsh: { optInOnly: true, optInPaths: [cwd] } },
  })
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-harness-in", cwd, events: [userEvent(0, "harness 层批准"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "the harness layer optInPaths applies")
  await mod.flush(fakeAgent({ id: "session-harness-out", cwd: outside, events: [userEvent(0, "harness 层未批准"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "the top-level list does not approve outside")
})

await test("a private override file is ignored entirely", async () => {
  const { home, cwd } = makeHome()
  const outside = mkdtempSync(path.join(tmpdir(), "digest-private-out-"))
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [cwd] })
  const override = path.join(home, "hindsight-digest.json")
  writeFileSync(override, JSON.stringify({
    apiUrl: "http://private.invalid:39197",
    apiToken: "private-token-000000000000",
    optInOnly: false,
    optInPaths: [outside],
  }))
  const mod = await freshModule(home)
  const config = mod.resolveConfig()
  equal(config.optInOnly, true, "resolved optInOnly comes from the official config")
  equal(config.optInPaths, [cwd], "resolved optInPaths comes from the official config")
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-private-in", cwd, events: [userEvent(0, "官方白名单内"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "the official whitelist still approves cwd")
  check(String(calls[0].url).startsWith("http://digest.invalid:39197/"), "the private file cannot change the server")
  await mod.flush(fakeAgent({ id: "session-private-out", cwd: outside, events: [userEvent(0, "私有覆盖想放行"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "the private file cannot approve outside or disable optInOnly")
})

await test("missing bank settings follow the official defaults", async () => {
  const { home, cwd } = makeHome()
  const base = readOfficialConfig(home)
  delete base.bankIdTemplate
  writeOfficialConfig(home, base)
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-official-default", cwd, events: [userEvent(0, "默认模板"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "one write")
  const expected = `coding-agent::${path.basename(cwd)}`
  equal(calls[0].url, `http://digest.invalid:39197/v1/default/banks/${encodeURIComponent(expected)}/memories`, "official default template")

  writeOfficialConfig(home, { ...base, dynamicBankId: false })
  equal(mod.bankFor(cwd, mod.resolveConfig()), "coding", "dynamicBankId:false falls back to the official static bank name")
  writeOfficialConfig(home, { ...base, dynamicBankId: false, bankId: "fixed-bank" })
  equal(mod.bankFor(cwd, mod.resolveConfig()), "fixed-bank", "dynamicBankId:false uses bankId")
})

await test("a linked worktree of an approved repo follows the main checkout", async () => {
  const { home } = makeHome()
  const main = mkdtempSync(path.join(tmpdir(), "digest-main-"))
  const wtParent = mkdtempSync(path.join(tmpdir(), "digest-wt-"))
  const wt = path.join(wtParent, "linked")
  const git = (args, cwd) => execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@invalid" },
  })
  git(["init", "-q"], main)
  git(["commit", "--allow-empty", "-qm", "init"], main)
  git(["worktree", "add", "-q", "--detach", wt], main)
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [main] })
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-wt", cwd: wt, events: [userEvent(0, "worktree 里的问题"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "the main checkout's approval covers its linked worktree")
  check(calls[0].url.includes(encodeURIComponent(`dsh::${path.basename(main)}`)), "worktree uploads to the main bank")

  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [main], resolveWorktrees: false })
  await mod.flush(fakeAgent({ id: "session-wt-off", cwd: wt, events: [userEvent(0, "worktree 关闭折叠"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "resolveWorktrees:false rejects the linked worktree")

  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, mapPathToBank: { [main]: "team::wt" }, resolveWorktrees: true })
  await mod.flush(fakeAgent({ id: "session-wt-map", cwd: wt, events: [userEvent(0, "worktree 映射"), assistantEvent(1, "回答")] }))
  equal(calls.length, 2, "mapPathToBank of the main checkout approves its linked worktree")
  check(calls[1].url.includes(encodeURIComponent("team::wt")), "the mapped bank is used")
})

await test("replayOrphans skips pending writes outside the whitelist or without cwd", async () => {
  const { home } = makeHome()
  const inside = mkdtempSync(path.join(tmpdir(), "digest-replay-in-"))
  const outside = mkdtempSync(path.join(tmpdir(), "digest-replay-out-"))
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [inside] })
  const pending = (id) => ({
    fromSeq: 0,
    toSeq: 1,
    operationId: "11111111-1111-5111-8111-111111111111",
    item: {
      content: `## 用户\n\n${id}`,
      document_id: `conversation:${id}`,
      update_mode: "append",
      timestamp: "2026-12-20T00:00:00.000Z",
      tags: ["source:conversation", "harness:dsh"],
    },
  })
  mkdirSync(path.join(home, "hindsight-digest"), { recursive: true })
  writeFileSync(path.join(home, "hindsight-digest", "state.json"), JSON.stringify({
    version: 2,
    sessions: {
      inside: { seq: -1, bank: `dsh::${path.basename(inside)}`, cwd: inside, pending: pending("inside") },
      outside: { seq: -1, bank: `dsh::${path.basename(outside)}`, cwd: outside, pending: pending("outside") },
      legacy: { seq: -1, bank: "dsh::legacy", pending: pending("legacy") },
    },
  }))
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.replayOrphans("other-session")
  equal(calls.length, 1, "only the whitelisted pending write is replayed")
  check(calls[0].url.includes(encodeURIComponent(`dsh::${path.basename(inside)}`)), "the inside bank was used")
  const state = readState(home)
  check(!state.sessions.inside.pending, "inside pending cleared")
  check(Boolean(state.sessions.outside.pending), "outside pending left alone")
  check(Boolean(state.sessions.legacy.pending), "legacy pending without cwd left alone")
})

await test("adding a workspace to optInPaths later never backfills earlier turns", async () => {
  const { home, cwd } = makeHome()
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [] })
  const mod = await freshModule(home)
  const events = [userEvent(0, "加入白名单之前的话"), assistantEvent(1, "加入之前回答")]
  const agent = fakeAgent({ id: "session-late-in", cwd, events })
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(agent)
  equal(calls.length, 0, "outside writes nothing")
  equal(readState(home).sessions["session-late-in"].seq, 1, "cursor has moved past the skipped turn")

  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [cwd] })
  events.push(userEvent(2, "加入白名单之后的话"), assistantEvent(3, "加入之后回答"))
  await mod.flush(agent)
  equal(calls.length, 1, "after approval only the next turn is written")
  const content = calls[0].body.items[0].content
  check(content.includes("加入白名单之后的话"), "the post-approval turn is written")
  check(!content.includes("加入白名单之前的话") && !content.includes("加入之前回答"), "pre-approval turns are not backfilled")
})

await test("a workspace removed from the whitelist stops replaying and drops its pending batch", async () => {
  const { home, cwd } = makeHome()
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [cwd] })
  const mod = await freshModule(home)
  const calls = stubFetch(() => { throw new Error("connection reset") })
  const agent = fakeAgent({ id: "session-leave", cwd, events: [userEvent(0, "会失败的轮次"), assistantEvent(1, "回答")] })
  await mod.flush(agent)
  equal(calls.length, 1, "the write was attempted while approved")
  check(Boolean(readState(home).sessions["session-leave"].pending), "failure kept pending")

  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, optInPaths: [] })
  await mod.flush(agent)
  equal(calls.length, 1, "outside the whitelist the pending batch is not retried")
  const state = readState(home).sessions["session-leave"]
  check(!state.pending, "pending dropped")
  equal(state.seq, 1, "cursor advanced past the skipped batch")
})

await test("mapPathToBank entries both approve a workspace and route its uploads", async () => {
  const { home, cwd } = makeHome()
  const outside = mkdtempSync(path.join(tmpdir(), "digest-map-out-"))
  writeOfficialConfig(home, { ...readOfficialConfig(home), optInOnly: true, mapPathToBank: { [cwd]: "team::shared" } })
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-mapped", cwd, events: [userEvent(0, "映射到共享库"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "mapPathToBank approves the path under optInOnly")
  equal(calls[0].url, `http://digest.invalid:39197/v1/default/banks/${encodeURIComponent("team::shared")}/memories`, "mapped bank used")
  equal(readState(home).sessions["session-mapped"].bank, "team::shared", "state stores the mapped bank")
  await mod.flush(fakeAgent({ id: "session-mapped-out", cwd: outside, events: [userEvent(0, "不在映射里"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "an unmapped directory stays inert")
})

await test("mapPathToBank takes the longest prefix and overrides bankId", async () => {
  const { home } = makeHome()
  const base = mkdtempSync(path.join(tmpdir(), "digest-map-longest-"))
  const wide = path.join(base, "work")
  const deep = path.join(wide, "proj")
  const nested = path.join(deep, "sub")
  mkdirSync(nested, { recursive: true })
  writeOfficialConfig(home, {
    ...readOfficialConfig(home),
    optInOnly: true,
    bankId: "fixed::bank",
    mapPathToBank: { [wide]: "team::wide", [deep]: "team::deep" },
  })
  const mod = await freshModule(home)
  const calls = stubFetch(() => jsonResponse(200))
  await mod.flush(fakeAgent({ id: "session-map-deep", cwd: nested, events: [userEvent(0, "最长前缀"), assistantEvent(1, "回答")] }))
  equal(calls.length, 1, "mapped path writes")
  equal(calls[0].url, `http://digest.invalid:39197/v1/default/banks/${encodeURIComponent("team::deep")}/memories`, "longest prefix wins over wider mapping and bankId")
})

// ---------------------------------------------------------------------------
// content contract against a real log
// ---------------------------------------------------------------------------

const logIndex = process.argv.indexOf("--log")
const logPath = logIndex === -1 ? undefined : process.argv[logIndex + 1]

function readSessionLog(file) {
  const raw = readFileSync(file)
  const compressed = raw.length >= 4 && raw[0] === 0x28 && raw[1] === 0xb5 && raw[2] === 0x2f && raw[3] === 0xfd
  const text = compressed ? zstdDecompressSync(raw).toString("utf8") : raw.toString("utf8")
  const entries = text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line))
  const [header, ...events] = entries
  return { header, events: events.filter((event) => typeof event.seq === "number") }
}

if (logPath) {
  const { extractDigest, hasBareReceiptLine } = await import(path.join(ROOT, "src", "digest.js"))
  const { header, events } = readSessionLog(logPath)
  const whole = extractDigest(events)

  await test("real log: no tool, hook, or injected-context traces", async () => {
    check(whole.markdown.length > 0, "rendered something")
    for (const needle of ["tool/call", "tool/result", "tool_use", "<system-reminder>", "agent-instructions", "runtime-context"]) {
      check(!whole.markdown.includes(needle), `output contains ${needle}`)
    }
    check(!hasBareReceiptLine(whole.markdown), "bare receipt line present")
  })

  await test("real log: every kept question has its answer", async () => {
    const questions = whole.markdown.split("\n").filter((line) => line.startsWith("- Q: "))
    const answers = whole.markdown.split("\n").filter((line) => line.startsWith("  A: "))
    equal(questions.length, answers.length, "Q/A pairing")
  })

  await test("real log: passing the last seq yields nothing", async () => {
    const last = events[events.length - 1].seq
    const empty = extractDigest(events, { afterSeq: last })
    equal(empty.markdown, "", "markdown for a cursor at the end")
  })

  await test("real log: a mid-turn interjection keeps both user messages", async () => {
    let turnStart = null
    let seen = []
    let window = null
    for (const event of events) {
      if (event.type === "turn/start") {
        turnStart = event.seq
        seen = []
        continue
      }
      if (event.type === "user/message" && event.data?.source?.kind === "user") {
        seen.push(event)
        if (seen.length === 2 && turnStart !== null) {
          window = { from: turnStart, first: seen[0], second: seen[1] }
          break
        }
      }
    }
    if (!window) {
      console.log("     (skipped: this log has no turn with two user messages)")
      return
    }
    const slice = extractDigest(events, { afterSeq: window.from - 1 })
    const firstText = window.first.data.content.map((block) => block.text).join("").trim().slice(0, 24)
    const secondText = window.second.data.content.map((block) => block.text).join("").trim().slice(0, 24)
    check(slice.markdown.includes(firstText), "first user message missing")
    check(slice.markdown.includes(secondText), "second user message missing")
  })
} else {
  console.log("skip real-log checks (pass --log <session.v4.jsonl.zstd>)")
}

// ---------------------------------------------------------------------------

restoreAll()
const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(` - ${entry.name}: ${entry.error}`)
  process.exit(1)
}
