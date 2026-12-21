#!/usr/bin/env node
/**
 * Read-only compatibility report for the surfaces this plugin stands on.
 *
 *   node bin/compat.js [--cwd <dir>] [--upstream <package dir>] [--dsh <checkout>] [--json]
 *
 * Answers one question after every DSH or upstream upgrade: does the contract
 * still hold? Exit code 0 means no FAIL; 1 means at least one FAIL. It reads
 * installed files only — nothing is written and nothing is sent.
 */

import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { bankFor, resolveConfig, upstreamConfig } from "../index.js"

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const OK = "OK"
const WARN = "WARN"
const FAIL = "FAIL"
const SKIP = "SKIP"

const rows = []

function record(area, name, status, detail) {
  rows.push({ area, name, status, detail })
}

function readText(file) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function readJson(file) {
  const text = readText(file)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function parseArgs(argv) {
  const options = { cwd: process.cwd(), json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--json") options.json = true
    else if (arg === "--cwd") options.cwd = path.resolve(argv[index + 1] || "")
    else if (arg === "--upstream") options.upstream = path.resolve(argv[index + 1] || "")
    else if (arg === "--dsh") options.dsh = path.resolve(argv[index + 1] || "")
    else throw new Error(`unknown argument: ${arg}`)
    if (arg !== "--json") index += 1
  }
  return options
}

function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh")
}

function dshCheckout(explicit) {
  if (explicit) return explicit
  if (process.env.DSH_REPO) return process.env.DSH_REPO
  const install = process.env.DSH_INSTALL_DIR
  if (!install) return undefined
  const root = path.dirname(path.dirname(install))
  return existsSync(path.join(root, "packages")) ? root : undefined
}

function dshVersion() {
  try {
    return execFileSync("dsh", ["--version"], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] }).trim()
  } catch {
    return undefined
  }
}

function findUpstream(explicit) {
  if (explicit) return explicit
  const profiles = path.join(dshHome(), "profiles")
  let entries
  try {
    entries = readdirSync(profiles)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    const dir = path.join(profiles, entry, "node_modules", "@vectorize-io", "hindsight-coding-agents")
    if (existsSync(path.join(dir, "package.json"))) return dir
  }
  return undefined
}

/** The upstream view, re-derived here on purpose: it must agree with our reader. */
function resolveUpstreamIndependently() {
  const configPath = process.env.HINDSIGHT_CONFIG || path.join(os.homedir(), ".hindsight", "coding-agent.json")
  const file = readJson(configPath) || {}
  const booleans = new Set(["dynamicBankId", "resolveWorktrees", "optInOnly", "disabled", "retainSessions"])
  const lists = new Set(["optInPaths"])
  const envKeys = {
    HINDSIGHT_API_URL: "apiUrl",
    HINDSIGHT_API_TOKEN: "apiToken",
    HINDSIGHT_BANK_ID: "bankId",
    HINDSIGHT_BANK_ID_TEMPLATE: "bankIdTemplate",
    HINDSIGHT_DYNAMIC_BANK_ID: "dynamicBankId",
    HINDSIGHT_RESOLVE_WORKTREES: "resolveWorktrees",
    HINDSIGHT_OPT_IN_ONLY: "optInOnly",
    HINDSIGHT_OPT_IN_PATHS: "optInPaths",
    HINDSIGHT_DISABLED: "disabled",
    HINDSIGHT_RETAIN_SESSIONS: "retainSessions",
  }
  const env = {}
  for (const [name, key] of Object.entries(envKeys)) {
    const value = process.env[name]
    if (value === undefined || value.trim() === "") continue
    if (booleans.has(key)) {
      env[key] = ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
    } else if (lists.has(key)) {
      const items = value.split(",").map((entry) => entry.trim()).filter(Boolean)
      if (items.length) env[key] = items
    } else {
      env[key] = value
    }
  }
  const harness = file.harnesses && typeof file.harnesses === "object" ? file.harnesses.dsh : undefined
  return { ...env, ...file, ...(harness && typeof harness === "object" ? harness : {}) }
}

function gitProjectRoot(directory) {
  const options = { cwd: directory, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }
  try {
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], options).trim()
    if (common && path.basename(common) === ".git") return path.dirname(common)
  } catch {
    /* not a repository */
  }
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], options).trim()
    if (top) return top
  } catch {
    /* not a repository */
  }
  return undefined
}

function gitProjectName(directory) {
  return path.basename(gitProjectRoot(directory) || directory) || "unknown"
}

/** The official plugin bank rule, re-derived: same template, same placeholders. */
function upstreamConfiguredDir(dir) {
  const expanded = dir === "~" || dir.startsWith("~/") ? path.join(os.homedir(), dir.slice(1)) : dir
  return path.normalize(expanded).replace(new RegExp(`\\${path.sep}+$`), "")
}

function upstreamMappedBank(cfg, directory) {
  const map = cfg.mapPathToBank
  if (!map || typeof map !== "object") return undefined
  const directories = [path.normalize(directory)]
  if (cfg.resolveWorktrees ?? true) {
    const root = gitProjectRoot(directory)
    const normalizedRoot = root ? path.normalize(root) : ""
    if (normalizedRoot && normalizedRoot !== directories[0]) directories.push(normalizedRoot)
  }
  for (const cwd of directories) {
    let best
    for (const [dir, value] of Object.entries(map)) {
      if (typeof dir !== "string") continue
      const prefix = upstreamConfiguredDir(dir)
      if (cwd === prefix || cwd.startsWith(prefix + path.sep)) {
        if (!best || prefix.length > best.len) best = { len: prefix.length, value }
      }
    }
    if (best) return best.value
  }
  return undefined
}

function upstreamBankFor(cwd, cfg) {
  const directory = path.resolve(cwd)
  const mapped = upstreamMappedBank(cfg, directory)
  if (mapped) return mapped
  const dynamic = cfg.dynamicBankId !== undefined ? cfg.dynamicBankId : !cfg.bankId
  if (!dynamic) return cfg.bankId || "coding"
  const template = cfg.bankIdTemplate || "coding-agent::{gitProject}"
  const values = {
    harness: "dsh",
    project: path.basename(directory) || "unknown",
    gitProject: cfg.resolveWorktrees === false ? path.basename(directory) || "unknown" : gitProjectName(directory),
    channel: process.env.HINDSIGHT_CHANNEL_ID || "default",
    user: process.env.HINDSIGHT_USER_ID || "anonymous",
  }
  let out = ""
  let rest = String(template)
  for (;;) {
    const open = rest.indexOf("{")
    const close = open === -1 ? -1 : rest.indexOf("}", open + 1)
    if (open === -1 || close === -1) return out + rest
    out += rest.slice(0, open)
    const name = rest.slice(open + 1, close)
    out += Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : "unknown"
    rest = rest.slice(close + 1)
  }
}

function semver(range, version, root) {
  if (!root) return undefined
  const modulePath = path.join(root, "node_modules", "semver")
  if (!existsSync(modulePath)) return undefined
  try {
    const mod = createRequire(import.meta.url)(modulePath)
    return mod.satisfies(version, range, { includePrerelease: true })
  } catch {
    return undefined
  }
}

const options = parseArgs(process.argv.slice(2))
const checkout = dshCheckout(options.dsh)
const upstreamDir = findUpstream(options.upstream)
const running = dshVersion()
const upstreamPackage = upstreamDir ? readJson(path.join(upstreamDir, "package.json")) : undefined
const upstreamDist = upstreamDir ? readText(path.join(upstreamDir, "dist", "dsh.js")) : undefined
const config = resolveConfig()
const ours = upstreamConfig()
const theirs = resolveUpstreamIndependently()

// ---- versions -------------------------------------------------------------
record("version", "DSH", running ? OK : SKIP, running || "dsh --version unavailable")
record("version", "official hindsight plugin", upstreamPackage && upstreamPackage.version ? OK : SKIP,
  upstreamPackage ? `${upstreamPackage.version}  ${upstreamDir}` : "not installed in this profile")

// ---- upstream dist probes -------------------------------------------------
const upstreamProbes = [
  ["write-back still honours retainSessions", ["!cfg.retainSessions"]],
  ["retainSessions still defaults to on", ["retainSessions: raw.retainSessions ?? true"]],
  ["session document id is conversation:<id>", ["const refId", "conversation:"]],
  ["replace mode still sends no update_mode", ["updateMode: append ? ", ": void 0"]],
  ["bank input is still session.header.cwd", ["agent.session.header.cwd || process.cwd()"]],
  ["subagent sessions are still skipped", ["origin ===", "subagent"]],
  ["HINDSIGHT_RETAIN_SESSIONS is still read", ["HINDSIGHT_RETAIN_SESSIONS"]],
  ["opt-in gate still reads optInPaths and mapPathToBank", ["function isOptedIn(", "config2.optInPaths", "mapPathToBank"]],
  ["HINDSIGHT_OPT_IN_ONLY is still read", ["HINDSIGHT_OPT_IN_ONLY"]],
  ["HINDSIGHT_OPT_IN_PATHS is still read", ["HINDSIGHT_OPT_IN_PATHS"]],
  ["default bank template is still coding-agent::{gitProject}", ["DEFAULT_BANK_NAME = \"coding\"", "DEFAULT_TEMPLATE = \"coding-agent::{gitProject}\""]],
  ["bank derivation still uses dynamicBankId ?? !bankId and falls back to coding", ["config2.dynamicBankId ?? !config2.bankId", "config2.bankId || DEFAULT_BANK_NAME"]],
]
for (const [name, needles] of upstreamProbes) {
  if (upstreamDist === undefined) {
    record("upstream", name, SKIP, "dist/dsh.js not readable")
    continue
  }
  const missing = needles.filter((needle) => !upstreamDist.includes(needle))
  record("upstream", name, missing.length === 0 ? OK : FAIL,
    missing.length === 0 ? "marker present" : `missing: ${missing.join(", ")}`)
}

// ---- configuration parity -------------------------------------------------
const parityKeys = [
  "apiUrl", "apiToken", "bankId", "bankIdTemplate", "dynamicBankId", "resolveWorktrees",
  "optInOnly", "optInPaths", "mapPathToBank", "disabled", "retainSessions",
]
const drift = parityKeys.filter((key) => JSON.stringify(ours[key]) !== JSON.stringify(theirs[key]))
record("config", "our reader agrees with the upstream resolver", drift.length === 0 ? OK : FAIL,
  drift.length === 0 ? "same keys, same values" : `differs on: ${drift.join(", ")}`)
const upstreamOptIn = {
  optInOnly: theirs.optInOnly ?? false,
  optInPaths: Array.isArray(theirs.optInPaths)
    ? theirs.optInPaths.filter((entry) => typeof entry === "string" && entry.trim() !== "")
    : [],
  mapPathToBank: theirs.mapPathToBank,
}
const ourOptIn = {
  optInOnly: config.optInOnly,
  optInPaths: config.optInPaths,
  mapPathToBank: config.mapPathToBank,
}
record("config", "resolved opt-in keys match upstream", JSON.stringify(ourOptIn) === JSON.stringify(upstreamOptIn) ? OK : FAIL,
  JSON.stringify(ourOptIn) === JSON.stringify(upstreamOptIn) ? "optInOnly / optInPaths / mapPathToBank" : `ours=${JSON.stringify(ourOptIn)} upstream=${JSON.stringify(upstreamOptIn)}`)
record("config", "official session write-back is off", config.retainSessions ? FAIL : OK,
  config.retainSessions
    ? "retainSessions resolves true — both plugins will append to the same conversation:<id> document"
    : "retainSessions resolves false, so this plugin owns conversation:<id>")
record("config", "server", config.apiUrl ? OK : WARN,
  `${config.apiUrl || "not configured"}${config.apiToken ? "" : "  (no apiToken)"}`)

// ---- bank agreement -------------------------------------------------------
const ourBank = bankFor(options.cwd, config)
const theirBank = upstreamBankFor(options.cwd, theirs)
const bankStatus = ourBank === theirBank ? OK : FAIL
record("config", "both plugins resolve the same bank", bankStatus,
  ourBank === theirBank
    ? ourBank
    : `${ourBank} (ours) vs ${theirBank} (upstream)`)

// ---- dsh source probes ----------------------------------------------------
// Every probe names one thing the plugin cannot survive losing: a missing
// needle turns into FAIL — or WARN where only one input of the digest degrades
// — on the next upgrade, instead of the plugin going quietly idle.
const dshProbes = [
  ["agent/turn-stopping is declared", "packages/core/agent/src/runtime-types.ts", ["agent/turn-stopping"], FAIL],
  ["agent/disposed is declared", "packages/core/agent/src/runtime-types.ts", ["agent/disposed"], FAIL],
  ["the dispatcher injects the listener's agent", "packages/core/agent/src/dispatch.ts", ["{ ...payload, agent }"], FAIL],
  ["agent/disposed carries its agent", "packages/core/agent/src/index.ts", ["'agent/disposed', { agent: entry.agent }"], FAIL],
  ["Agent exposes .session", "packages/core/agent/src/runtime-types.ts", ["readonly session: Session"], FAIL],
  ["Session.readEvents() exists", "packages/core/session/src/session.ts", ["readEvents("], FAIL],
  ["Session.snapshotEvents() still exists", "packages/core/session/src/session.ts", ["snapshotEvents("], WARN],
  ["Session.header keeps id, cwd, origin", "packages/core/session/src/types.ts", ["readonly id: SessionId", "readonly cwd?: string", "readonly origin?: SessionOrigin"], FAIL],
  ["Session keeps inheritedEventCount", "packages/core/session/src/session.ts", ["readonly inheritedEventCount: SessionLogOffset"], FAIL],
  ["session/event hands over (session, event)", "packages/core/session/src/index.ts", ["'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent)"], FAIL],
  ["turn/end is still a session event", "packages/core/session/src/known-event-types.ts", ["'turn/end',"], FAIL],
  ["user/message still carries source.kind === 'user'", "packages/llm/llm/src/message.ts", ["user: { kind: 'user' }"], FAIL],
  ["text blocks are still {type:'text', text}", "packages/llm/llm/src/types.ts", ["'text': TextBlock"], FAIL],
  ["ask_user_question still answers id/selected/custom", "packages/interaction/tool-ask-user/src/index.ts", ["name: 'ask_user_question'", "selected: [...answer.selected]"], WARN],
  ["compatibility check includes prereleases", "packages/boot/app-boot/src/plugin-compatibility.ts", ["includePrerelease"], WARN],
]
for (const [name, relative, needles, missingStatus] of dshProbes) {
  if (!checkout) {
    record("dsh", name, SKIP, "checkout not found (pass --dsh)")
    continue
  }
  const source = readText(path.join(checkout, relative))
  if (source === undefined) {
    record("dsh", name, SKIP, `${relative} not readable`)
    continue
  }
  const missing = needles.filter((needle) => !source.includes(needle))
  record("dsh", name, missing.length === 0 ? OK : missingStatus,
    missing.length === 0 ? "marker present" : `missing: ${missing.join(", ")}`)
}

// ---- declared requirement -------------------------------------------------
const own = readJson(path.join(ROOT, "package.json"))
const declared = own && own.engines ? own.engines.dsh : undefined
if (!declared) {
  record("declared", "engines.dsh", WARN, "missing — a breaking release would not be refused")
} else if (!running) {
  record("declared", "engines.dsh", SKIP, `${declared} (running version unknown)`)
} else {
  const satisfied = semver(declared, running, checkout)
  record("declared", "engines.dsh", satisfied === undefined ? SKIP : satisfied ? OK : FAIL,
    `${declared} vs ${running}${satisfied === undefined ? "  (semver not locatable)" : ""}`)
}

// ---- report ---------------------------------------------------------------
const failed = rows.filter((row) => row.status === FAIL)
const warned = rows.filter((row) => row.status === WARN)

if (options.json) {
  console.log(JSON.stringify({
    dsh: running || null,
    upstream: upstreamPackage ? upstreamPackage.version : null,
    cwd: options.cwd,
    rows,
  }, null, 2))
} else {
  console.log("dsh-hindsight-digest compatibility report")
  console.log(`DSH              ${running || "unknown"}`)
  console.log(`upstream plugin  ${upstreamPackage ? upstreamPackage.version : "not installed"}${upstreamDir ? `   ${upstreamDir}` : ""}`)
  console.log(`cwd              ${options.cwd}`)
  console.log(`bank             ${ourBank}`)
  console.log("")
  const width = Math.max(...rows.map((row) => row.name.length))
  for (const row of rows) {
    console.log(`${row.status.padEnd(4)}  ${row.area.padEnd(8)}  ${row.name.padEnd(width)}  ${row.detail}`)
  }
  console.log("")
  console.log(`${rows.length} checks: ${rows.length - failed.length - warned.length} ok, ${warned.length} warn, ${failed.length} fail`)
}

process.exitCode = failed.length > 0 ? 1 : 0
