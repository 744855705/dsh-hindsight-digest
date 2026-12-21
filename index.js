/**
 * dsh-hindsight-digest — host-plane Cordis plugin.
 *
 * At every turn boundary it takes the events appended since the session cursor,
 * keeps only the decision layer (user text, assistant text, ask exchanges — see
 * `src/digest.js`), appends that to one `conversation:<sessionId>` document in a
 * self-hosted Hindsight bank, and advances the cursor only after the write
 * succeeded.
 *
 * Writes are immediate on purpose. The server already returns as soon as the
 * text is stored (`async: true`); only fact extraction runs in the background.
 * A client-side delay would hold the text in process memory, where closing the
 * app throws it away — so the durability of the write wins over saving one
 * `retain_extract_facts` call per turn.
 *
 * Invariants that matter more than features:
 *   - a listener here MUST NOT throw: a throwing `agent/turn-stopping` listener
 *     ends the turn with an error and pollutes the host flow.
 *   - the cursor moves only after a 2xx; a failed write is retried with the
 *     SAME operation_id, so the server's dedupe keeps the document single.
 *   - a session that existed before this process started is never backfilled.
 *   - a boundary that arrives while the same session is still writing is owed a
 *     second pass; it is never folded into the in-flight write.
 */

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { extractDigest } from "./src/digest.js"
import { BankResolutionError, deriveBankId, isOptedIn, readOfficialConfig, resolveOfficialConfig } from "./src/official-gate.js"

export const name = "hindsight-digest"

/** Sessions that predate this process are history, not input (no backfill). */
const BOOT_AT = Date.now()

const HARNESS = "dsh"
const RETAIN_TAGS = ["source:conversation", "harness:dsh"]
const REQUEST_TIMEOUT_MS = 5000
const STATE_VERSION = 2
const MAX_STATE_SESSIONS = 200

/**
 * Environment names still read directly here. Every other setting — including
 * the opt-in whitelist and bank defaults — goes through the official resolver
 * copied into `src/official-gate.js`, so both plugins read the same shared
 * config and resolve missing values identically.
 */
const CONFIG_ENV = "HINDSIGHT_CONFIG"

// ---------------------------------------------------------------------------
// paths
// ---------------------------------------------------------------------------

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

function homeDir() {
  return os.homedir()
}

function stateFile() {
  return path.join(dshHome(), "hindsight-digest", "state.json")
}

function sharedConfigFile() {
  return process.env[CONFIG_ENV] || path.join(homeDir(), ".hindsight", "coding-agent.json")
}

// ---------------------------------------------------------------------------
// logging — never echo the token, never throw
// ---------------------------------------------------------------------------

function redact(text, config) {
  let out = String(text ?? "")
  const token = config?.apiToken
  if (token && token.length >= 8) out = out.split(token).join("<redacted>")
  return out
}

function logError(where, error, config) {
  try {
    console.error(`[hindsight-digest] ${where}: ${redact(error?.message ?? error, config)}`)
  } catch {
    /* a log line must never fail a hook */
  }
}

function logWarn(message) {
  try {
    console.warn(`[hindsight-digest] ${message}`)
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

function readJsonFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * `flushIntervalMinutes` existed in 0.2.0 only. It is gone with the batching
 * timer; a file that still carries it keeps working, with one warning.
 */
let obsoleteIntervalWarned = false
function noteObsoleteInterval(merged) {
  if (obsoleteIntervalWarned || !("flushIntervalMinutes" in merged)) return
  obsoleteIntervalWarned = true
  logWarn("flushIntervalMinutes is no longer used (writes happen every turn); ignoring it")
}

/** The official plugin's raw config: env, then file, then `harnesses.dsh`. */
export function upstreamConfig() {
  return readOfficialConfig(sharedConfigFile(), HARNESS)
}

/**
 * Resolve the effective configuration exactly as the official plugin does.
 * There is no plugin-private config file: env, the shared file and its
 * `harnesses.dsh` layer are the only inputs, and every default comes from the
 * copy of the official resolver in `src/official-gate.js`. Everything is
 * re-read on every turn so a fix takes effect without a restart.
 */
export function resolveConfig() {
  const raw = upstreamConfig()
  noteObsoleteInterval(raw)
  const resolved = resolveOfficialConfig(raw)
  return {
    ...resolved,
    apiUrl: typeof resolved.apiUrl === "string" ? resolved.apiUrl.trim().replace(/\/+$/, "") : "",
    apiToken: typeof resolved.apiToken === "string" ? resolved.apiToken.trim() : "",
  }
}

// ---------------------------------------------------------------------------
// bank naming — identical to the official plugin's deriveBankId
// ---------------------------------------------------------------------------

export function bankFor(cwd, config) {
  try {
    return deriveBankId(config, cwd || process.cwd(), HARNESS)
  } catch (error) {
    if (error instanceof BankResolutionError) {
      logWarn(`bank unresolved: skipping (${error.message})`)
      return undefined
    }
    throw error
  }
}

// ---------------------------------------------------------------------------
// branch naming — a tag on the item, never the bank id
// ---------------------------------------------------------------------------

/**
 * `branch:<name>` for the retain item. Thirty-second cache: a burst of turns
 * costs one `git` fork, yet a checkout made mid-session is picked up. A detached
 * HEAD is `detached`, and a directory outside git gets no tag at all.
 */
const BRANCH_TTL_MS = 30_000
const branchCache = new Map()

export function branchFor(cwd) {
  const directory = path.resolve(cwd || process.cwd())
  const cached = branchCache.get(directory)
  if (cached && Date.now() - cached.at < BRANCH_TTL_MS) return cached.value
  const options = { cwd: directory, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }
  let value
  try {
    value = execFileSync("git", ["symbolic-ref", "--short", "-q", "HEAD"], options).trim() || undefined
  } catch {
    /* detached HEAD (or no repository) — tell them apart below */
  }
  if (value === undefined) {
    try {
      value = execFileSync("git", ["rev-parse", "--short", "HEAD"], options).trim() ? "detached" : undefined
    } catch {
      value = undefined
    }
  }
  branchCache.set(directory, { value, at: Date.now() })
  return value
}

// ---------------------------------------------------------------------------
// state — `~/.dsh/hindsight-digest/state.json`
// ---------------------------------------------------------------------------

let state
let stateLoadAttempted = false

function loadState() {
  if (stateLoadAttempted) return state
  stateLoadAttempted = true
  const parsed = readJsonFile(stateFile())
  state = {
    version: STATE_VERSION,
    bootAt: new Date(BOOT_AT).toISOString(),
    ...(parsed && typeof parsed.upstreamRetain === "string" ? { upstreamRetain: parsed.upstreamRetain } : {}),
    sessions: parsed && typeof parsed.sessions === "object" && parsed.sessions ? parsed.sessions : {},
  }
  return state
}

function pruneState() {
  const entries = Object.entries(state.sessions)
  if (entries.length <= MAX_STATE_SESSIONS) return
  entries
    .sort((left, right) => String(right[1]?.updatedAt ?? "").localeCompare(String(left[1]?.updatedAt ?? "")))
    .slice(MAX_STATE_SESSIONS)
    .forEach(([sessionId]) => delete state.sessions[sessionId])
}

function saveState() {
  try {
    const file = stateFile()
    mkdirSync(path.dirname(file), { recursive: true })
    pruneState()
    const temporary = `${file}.tmp-${process.pid}`
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`)
    renameSync(temporary, file)
  } catch (error) {
    logWarn(`state not persisted (${redact(error?.message ?? error)}); continuing in memory`)
  }
}

// ---------------------------------------------------------------------------
// host accessors
// ---------------------------------------------------------------------------

/**
 * Session events for a whole-log read.
 *
 * `readEvents()` is the supported reader; `snapshotEvents()` is the older
 * synchronous one DSH deprecated but still implements, kept as the fallback so
 * an older host keeps working; `.events` is the last resort.
 */
export async function sessionEvents(session) {
  if (session && typeof session.readEvents === "function") {
    try {
      const events = await session.readEvents()
      if (Array.isArray(events)) return events
    } catch {
      /* fall through to the synchronous readers */
    }
  }
  if (session && typeof session.snapshotEvents === "function") {
    try {
      const snapshot = session.snapshotEvents()
      if (Array.isArray(snapshot)) return snapshot
    } catch {
      /* fall through */
    }
  }
  if (session && Array.isArray(session.events)) return session.events
  return undefined
}

let contractWarned = false
function warnContractOnce() {
  if (contractWarned) return
  contractWarned = true
  logWarn("host contract mismatch (no session.readEvents()/snapshotEvents()/session.events) — going idle")
}

// ---------------------------------------------------------------------------
// write to Hindsight
// ---------------------------------------------------------------------------

/** Deterministic UUIDv5-shaped id derived from sha1, so a retry dedupes server-side. */
export function operationId(...parts) {
  const digest = createHash("sha1").update(parts.join("|")).digest()
  const bytes = Buffer.from(digest.subarray(0, 16))
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

async function sendJson(config, method, url, body) {
  return fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.apiToken}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
}

function bankUrl(config, bank, suffix = "") {
  return `${config.apiUrl}/v1/default/banks/${encodeURIComponent(bank)}${suffix}`
}

/**
 * POST one append. A 404 means the bank does not exist yet: create it with an
 * empty PUT and retry exactly once, as the brief specifies.
 */
async function postRetain(config, bank, payload) {
  const body = {
    items: [payload.item],
    async: true,
    operation_id: payload.operationId,
  }
  let response
  try {
    response = await sendJson(config, "POST", bankUrl(config, bank, "/memories"), body)
    if (response.status === 404) {
      await sendJson(config, "PUT", bankUrl(config, bank), {})
      response = await sendJson(config, "POST", bankUrl(config, bank, "/memories"), body)
    }
  } catch (error) {
    logError("retain request", error, config)
    return false
  }
  if (!response.ok) {
    let detail = ""
    try {
      detail = (await response.text()).slice(0, 200)
    } catch {
      /* ignore */
    }
    logError("retain rejected", new Error(`HTTP ${response.status} ${detail}`), config)
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// flush
// ---------------------------------------------------------------------------

function buildPayload(config, bank, sessionId, digest, batch, branch) {
  const fromSeq = batch[0].seq
  const toSeq = batch[batch.length - 1].seq
  let lastTime = Date.now()
  for (let index = batch.length - 1; index >= 0; index -= 1) {
    if (typeof batch[index].time === "number") {
      lastTime = batch[index].time
      break
    }
  }
  return {
    fromSeq,
    toSeq,
    operationId: operationId(config.apiUrl, bank, sessionId, fromSeq, toSeq),
    item: {
      content: digest.markdown,
      document_id: `conversation:${sessionId}`,
      update_mode: "append",
      timestamp: new Date(lastTime).toISOString(),
      tags: branch ? [...RETAIN_TAGS, `branch:${branch}`] : [...RETAIN_TAGS],
    },
  }
}

/** A flush accepts either the agent the host hands a listener, or a Session. */
function sessionOf(target) {
  if (!target) return undefined
  return target.session ?? target
}

let upstreamRetainWarned = false

/**
 * The official plugin's session write-back defaults to on and is held off only
 * by `retainSessions: false`. If it comes back, both plugins append to
 * `conversation:<sessionId>` and its non-append path rewrites the whole
 * document; say so once, and leave a mark in the state file.
 */
function warnUpstreamRetain() {
  if (upstreamRetainWarned) return
  upstreamRetainWarned = true
  logWarn("the official hindsight plugin has session write-back ON (retainSessions) — set retainSessions: false or the two writers will fight over conversation:<sessionId>")
  try {
    loadState().upstreamRetain = new Date().toISOString()
    saveState()
  } catch {
    /* state is best effort; the warning already happened */
  }
}

export async function flushSession(target) {
  const config = resolveConfig()
  if (config.disabled || !config.apiUrl || !config.apiToken) return
  if (config.retainSessions) warnUpstreamRetain()

  const session = sessionOf(target)
  const sessionId = session?.header?.id
  if (typeof sessionId !== "string" || !sessionId) return
  // A subagent's turns are the parent's tool behaviour, not user conversation.
  if (session.header.origin === "subagent") return

  const events = await sessionEvents(session)
  if (!events) {
    warnContractOnce()
    return
  }

  const inherited = Number.isFinite(session.inheritedEventCount) ? session.inheritedEventCount : 0
  const own = events.filter((event) => event && typeof event.seq === "number" && event.seq >= inherited)
  if (own.length === 0) return

  const cwd = session.header.cwd || process.cwd()
  const sessions = loadState().sessions
  let record = sessions[sessionId]
  if (!record || typeof record.seq !== "number") {
    // First sight of this session in this process. What it already held when
    // the process started is history and is never backfilled; what arrived
    // after that is input this process saw, so the cursor stops at the last
    // pre-boot event instead of jumping to the end. Jumping to the end dropped
    // the first turn of every session with no record yet — a resumed session,
    // a pruned or lost state file, and the session whose opening events landed
    // a moment before this module was evaluated while the user's turn came
    // after it.
    let cursor = inherited - 1
    for (const event of own) {
      if (typeof event.time === "number" && event.time < BOOT_AT && event.seq > cursor) cursor = event.seq
    }
    record = sessions[sessionId] = {
      seq: cursor,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      writes: 0,
      cwd,
    }
    if (cursor >= inherited) record.skippedBackfill = true
    saveState()
  }

  record.cwd = cwd

  // The official plugin's opt-in gate is checked before any bank resolution
  // or request: outside the whitelist nothing may be uploaded or created. The
  // cursor still advances and a pending batch is dropped, so a directory added
  // to optInPaths later never backfills turns produced while it was outside.
  if (!isOptedIn(config, cwd)) {
    for (const event of own) {
      if (event.seq > record.seq) record.seq = event.seq
    }
    delete record.pending
    record.updatedAt = new Date().toISOString()
    saveState()
    return
  }

  const bank = bankFor(cwd, config)
  if (!bank) return
  const branch = branchFor(cwd)

  // The bank is kept on the record so a failed write can be replayed from
  // another session, with no live agent to ask for a cwd.
  record.bank = bank

  // A previous attempt failed after the server may already have accepted it:
  // replay the exact same operation_id before building anything new.
  if (record.pending) {
    const replayed = await postRetain(config, bank, record.pending)
    if (!replayed) return
    record.seq = record.pending.toSeq
    record.updatedAt = new Date().toISOString()
    record.writes = (record.writes ?? 0) + 1
    delete record.pending
    saveState()
  }

  const batch = own.filter((event) => event.seq > record.seq)
  if (batch.length === 0) return

  const digest = extractDigest(batch)
  // A tool-only turn costs no request; the cursor still moves past it.
  if (!digest.segments.some((segment) => segment.role === "user")) {
    record.seq = batch[batch.length - 1].seq
    record.updatedAt = new Date().toISOString()
    saveState()
    return
  }

  const payload = buildPayload(config, bank, sessionId, digest, batch, branch)
  const written = await postRetain(config, bank, payload)
  record.updatedAt = new Date().toISOString()
  if (!written) {
    record.pending = payload
    saveState()
    return
  }
  record.seq = payload.toSeq
  record.writes = (record.writes ?? 0) + 1
  record.documentId = payload.item.document_id
  saveState()
  // A successful write is the cheapest moment to retry someone else's failure.
  await replayOrphans(sessionId)
}

let replayingOrphans = false
let orphanCwdWarned = false

/**
 * Re-send a failed write that belongs to a session other than the one being
 * flushed. The batch is kept in state with its own `bank` and `operation_id`, so
 * the retry is the same request the server already knows how to dedupe — a
 * session does not have to come back to life for its text to land. Runs after a
 * successful write and once at startup, one sweep at a time.
 */
export async function replayOrphans(currentSessionId) {
  if (replayingOrphans) return
  const config = resolveConfig()
  if (config.disabled || !config.apiUrl || !config.apiToken) return
  replayingOrphans = true
  try {
    const sessions = loadState().sessions
    for (const [sessionId, record] of Object.entries(sessions)) {
      if (sessionId === currentSessionId) continue
      const pending = record?.pending
      if (!pending) continue
      const bank = typeof record.bank === "string" && record.bank ? record.bank : ""
      if (!bank) {
        logWarn(`pending write for ${sessionId} has no recorded bank (pre-0.3.1 state); leaving it alone`)
        continue
      }
      const cwd = typeof record.cwd === "string" && record.cwd ? record.cwd : undefined
      if (cwd ? !isOptedIn(config, cwd) : config.optInOnly) {
        if (!cwd && !orphanCwdWarned) {
          orphanCwdWarned = true
          logWarn(`skipping pending write for ${sessionId}: no cwd recorded and optInOnly is on`)
        }
        continue
      }
      if (!(await postRetain(config, bank, pending))) continue
      record.seq = pending.toSeq
      record.updatedAt = new Date().toISOString()
      record.writes = (record.writes ?? 0) + 1
      delete record.pending
      saveState()
    }
  } catch (error) {
    logError("orphan replay", error, config)
  } finally {
    replayingOrphans = false
  }
}

/**
 * Per session: whether a flush pass is running and whether another is owed.
 * Sharing one promise would fold the newer turn into the write already in
 * flight and lose it — that write's cursor is fixed before the newer events
 * exist, so the caller's turn would wait for some later event, or for disposal.
 */
const inFlight = new Map()

/**
 * Flush one session; never rejects. A boundary that arrives mid-write sets
 * `again`, and the running pass reads the cursor again immediately instead of
 * letting that turn wait.
 */
export function flush(target) {
  const sessionId = sessionOf(target)?.header?.id
  if (typeof sessionId !== "string" || !sessionId) return Promise.resolve()
  const running = inFlight.get(sessionId)
  if (running) {
    running.again = true
    return running.promise
  }
  const entry = { again: false, promise: undefined }
  entry.promise = (async () => {
    try {
      do {
        entry.again = false
        await flushSession(target)
      } while (entry.again)
    } catch (error) {
      logError("flush", error, resolveConfig())
    } finally {
      inFlight.delete(sessionId)
    }
  })()
  inFlight.set(sessionId, entry)
  return entry.promise
}

// ---------------------------------------------------------------------------
// plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  if (!ctx || typeof ctx.on !== "function") {
    logWarn("ctx.on is unavailable — plugin disabled")
    return
  }
  loadState()
  // Recover whatever the previous process failed to write before it exited.
  void replayOrphans(undefined)

  // DSH 0.2.x offers no `agent/session-start` (older harness docs still name
  // it); the real edges are `agent/turn-stopping` below and `agent/disposed`.
  ctx.on("agent/turn-stopping", async ({ agent }) => {
    // Immediate: the text must be on the server before the app can be closed.
    try {
      await flush(agent)
    } catch (error) {
      logError("turn-stopping", error, resolveConfig())
    }
  })
  // A cancelled turn aborts before that dispatch, but the loop still appends
  // `turn/end` in its `finally`; catching that keeps an interrupted turn's text
  // from waiting for `agent/disposed`, which may be hours away.
  ctx.on("session/event", (session, event) => {
    if (!event || event.type !== "turn/end") return
    void flush(session).catch((error) => logError("turn/end flush", error, resolveConfig()))
  })
  ctx.on("agent/disposed", ({ agent }) => {
    // Last chance to capture the tail of a session that is going away. The
    // returned promise is ignored by the emit dispatch; a test awaits it.
    return flush(agent).catch((error) => logError("disposed flush", error, resolveConfig()))
  })
}

export default { name, apply }
