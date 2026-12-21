/**
 * Upstream-compatible opt-in gate and config layering.
 *
 * Copied from @vectorize-io/hindsight-coding-agents@0.9.1 dist/dsh.js
 * (src/core/git-layout.ts, bank path helpers, src/core/config.ts) so the
 * whitelist decision and config precedence are identical to the official
 * plugin's. Keep in lockstep with the installed upstream; bin/compat.js probes
 * the source markers.
 */

import { existsSync, readFileSync as readFileSync3 } from "node:fs"
import { homedir as homedir2 } from "node:os"
import { basename, dirname as dirname3, join as join4, normalize, sep } from "node:path"

// src/core/git-layout.ts
import { lstatSync, readFileSync as readFileSync2, realpathSync } from "node:fs";
import { dirname as dirname2, isAbsolute, join as join3, resolve } from "node:path";
var TRANSIENT = /* @__PURE__ */ new Set(["EAGAIN", "EMFILE", "ENFILE", "EBUSY", "EINTR", "EIO", "ETIMEDOUT"]);
var ATTEMPTS = 3;
var BACKOFF_MS = 20;
function errorCode(error51) {
  return error51?.code ?? "";
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
var TransientProbeError = class extends Error {
};
function entryKind(path) {
  try {
    const st = lstatSync(path);
    return st.isDirectory() ? "dir" : "file";
  } catch (error51) {
    if (TRANSIENT.has(errorCode(error51))) throw new TransientProbeError(errorCode(error51));
    return "none";
  }
}
function readTextOrNull(path) {
  try {
    return readFileSync2(path, "utf8");
  } catch (error51) {
    if (TRANSIENT.has(errorCode(error51))) throw new TransientProbeError(errorCode(error51));
    return null;
  }
}
function gitDirFromPointer(text, holder) {
  const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(text);
  if (!match) return null;
  const target = match[1];
  return isAbsolute(target) ? target : resolve(holder, target);
}
function commonDirOf(gitDir) {
  const pointer = entryKind(join3(gitDir, "commondir")) === "file" ? readTextOrNull(join3(gitDir, "commondir"))?.trim() : null;
  if (!pointer) return gitDir;
  return isAbsolute(pointer) ? pointer : resolve(gitDir, pointer);
}
function isBare(commonDir) {
  const config2 = readTextOrNull(join3(commonDir, "config"));
  return config2 !== null && /^\s*bare\s*=\s*true\s*$/im.test(config2);
}
function looksLikeBareRepository(directory) {
  return entryKind(join3(directory, "HEAD")) === "file" && entryKind(join3(directory, "objects")) === "dir" && entryKind(join3(directory, "refs")) === "dir";
}
function canonical(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
function resolved(commonDir) {
  if (entryKind(commonDir) !== "dir") return null;
  const canonicalDir = canonical(commonDir);
  return { status: "resolved", commonDir: canonicalDir, bare: isBare(canonicalDir) };
}
function probeOnce(directory) {
  let current2 = resolve(directory);
  for (; ; ) {
    const dotGit = join3(current2, ".git");
    const kind = entryKind(dotGit);
    if (kind === "dir") {
      const layout = resolved(commonDirOf(dotGit));
      if (layout) return layout;
    } else if (kind === "file") {
      const text = readTextOrNull(dotGit);
      const gitDir = text ? gitDirFromPointer(text, current2) : null;
      const layout = gitDir ? resolved(commonDirOf(gitDir)) : null;
      if (layout) return layout;
    }
    if (looksLikeBareRepository(current2)) {
      const layout = resolved(current2);
      if (layout) return layout;
    }
    const parent = dirname2(current2);
    if (parent === current2) return { status: "absent" };
    current2 = parent;
  }
}
function probeGitLayout(directory) {
  if (!directory) return { status: "absent" };
  let last = "";
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt) sleepSync(BACKOFF_MS * attempt);
    try {
      return probeOnce(directory);
    } catch (error51) {
      last = error51 instanceof TransientProbeError ? error51.message : errorCode(error51) || "unknown";
    }
  }
  return { status: "failed", reason: last };
}

function resolveProjectRoot(directory) {
  if (!directory) return { status: "absent" };
  const layout = probeGitLayout(directory);
  if (layout.status !== "resolved") return layout;
  const commonDir = layout.commonDir;
  if (basename(commonDir) === ".git") return { status: "resolved", root: dirname3(commonDir) };
  if (basename(commonDir).startsWith(".") && layout.bare) {
    return { status: "resolved", root: dirname3(commonDir) };
  }
  return { status: "resolved", root: commonDir };
}

var PROJECT_ROOT_ENV = ["CLAUDE_PROJECT_DIR"];
function nearestExistingDir(directory) {
  let current2 = directory;
  while (current2) {
    if (existsSync(current2)) return current2;
    const parent = dirname3(current2);
    if (parent === current2) return "";
    current2 = parent;
  }
  return "";
}
function mainWorktreeRoot(directory, sessionRoot = "") {
  const candidates = [
    nearestExistingDir(directory),
    sessionRoot,
    ...PROJECT_ROOT_ENV.map((v) => process.env[v] || "")
  ];
  let failure = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const projectRoot = resolveProjectRoot(candidate);
    if (projectRoot.status === "resolved") return projectRoot;
    if (projectRoot.status === "failed") failure = projectRoot;
  }
  return failure ?? { status: "absent" };
}

function configuredDir(dir) {
  const expanded = dir === "~" || dir.startsWith("~/") ? join4(homedir2(), dir.slice(1)) : dir;
  return normalize(expanded).replace(new RegExp(`\\${sep}+$`), "");
}
function isWithin(directory, configured, platform = process.platform) {
  if (platform === "win32") {
    directory = directory.toLowerCase();
    configured = configured.toLowerCase();
  }
  return directory === configured || directory.startsWith(configured + sep);
}
function mapLookup(map2, directory) {
  const cwd = normalize(directory);
  let best;
  for (const [dir, value] of Object.entries(map2)) {
    const p = configuredDir(dir);
    if (isWithin(cwd, p)) {
      if (!best || p.length > best.len) best = { len: p.length, value };
    }
  }
  return best?.value;
}
function lookupDirectories(config2, directory, sessionRoot = "") {
  const directories = [normalize(directory)];
  if (config2.resolveWorktrees ?? true) {
    const projectRoot = mainWorktreeRoot(directory, sessionRoot);
    const normalizedRoot = projectRoot.status === "resolved" ? normalize(projectRoot.root) : "";
    if (normalizedRoot && normalizedRoot !== directories[0]) directories.push(normalizedRoot);
  }
  return directories;
}
export function isOptedIn(config2, directory) {
  if (!config2.optInOnly) return true;
  if (!directory) return false;
  const directories = lookupDirectories(config2, directory);
  if (directories.some(
    (candidate) => (config2.optInPaths ?? []).some(
      (configured) => configured && isWithin(candidate, configuredDir(configured))
    )
  ))
    return true;
  const pathMap = config2.mapPathToBank;
  return Boolean(pathMap && directories.some((candidate) => mapLookup(pathMap, candidate)));
}

export function mappedBank(config2, directory, sessionRoot) {
  const pathMap = config2.mapPathToBank;
  if (!directory || !pathMap) return void 0;
  return lookupDirectories(config2, directory, sessionRoot).map((candidate) => mapLookup(pathMap, candidate)).find((bank) => bank !== void 0);
}

// src/core/template.ts
var PLACEHOLDER = /\{([a-zA-Z_]+)\}/g;
function applyTemplate(template, resolvers, what) {
  return template.replace(PLACEHOLDER, (_, name2) => {
    const resolve4 = resolvers[name2];
    if (!resolve4) {
      console.error(
        `hindsight: unknown ${what} placeholder "{${name2}}" \u2014 valid: ` + Object.keys(resolvers).sort().map((k) => `{${k}}`).join(", ")
      );
      return "unknown";
    }
    return resolve4();
  });
}

// src/core/bank.ts
var DEFAULT_BANK_NAME = "coding";
var DEFAULT_TEMPLATE = "coding-agent::{gitProject}";
var BankResolutionError = class extends Error {
  constructor(message) {
    super(message);
    this.name = "BankResolutionError";
  }
};
function projectNameOf(directory, sessionRoot) {
  return gitProjectName(directory, true, sessionRoot);
}
function dirName(directory) {
  return directory && basename(directory) || "unknown";
}
function gitProjectName(directory, resolveWorktrees, sessionRoot = "") {
  if (resolveWorktrees) {
    const projectRoot = mainWorktreeRoot(directory, sessionRoot);
    if (projectRoot.status === "resolved") return basename(projectRoot.root);
    if (projectRoot.status === "failed") {
      throw new BankResolutionError(
        `git probe failed for ${directory} (${projectRoot.reason}) \u2014 refusing to guess a bank id`
      );
    }
  }
  return dirName(sessionRoot || directory);
}
export function deriveBankId(config2, directory, harness = "coding", sessionRoot) {
  const mapped = mappedBank(config2, directory, sessionRoot);
  if (mapped) return mapped;
  const dynamic = config2.dynamicBankId ?? !config2.bankId;
  if (!dynamic) return config2.bankId || DEFAULT_BANK_NAME;
  const resolvers = {
    harness: () => harness,
    project: () => dirName(directory),
    gitProject: () => gitProjectName(directory, config2.resolveWorktrees ?? true, sessionRoot),
    channel: () => process.env.HINDSIGHT_CHANNEL_ID || "default",
    user: () => process.env.HINDSIGHT_USER_ID || "anonymous"
  };
  return applyTemplate(config2.bankIdTemplate || DEFAULT_TEMPLATE, resolvers, "bankIdTemplate");
}
export { BankResolutionError };

// src/core/config.ts (the fields this plugin reads, resolved exactly as upstream)
var CLOUD_URL = "https://api.hindsight.vectorize.io";
var DEFAULT_DAEMON_PORT = 9077;
export function resolveOfficialConfig(raw = {}) {
  const serverMode = ["cloud", "self-hosted", "daemon"].includes(raw.serverMode) ? raw.serverMode : "cloud";
  const apiPort = raw.apiPort || DEFAULT_DAEMON_PORT;
  return {
    serverMode,
    apiUrl: serverMode === "daemon" ? `http://127.0.0.1:${apiPort}` : raw.apiUrl ?? CLOUD_URL,
    apiToken: raw.apiToken || void 0,
    apiPort,
    bankId: raw.bankId,
    dynamicBankId: raw.dynamicBankId,
    bankIdTemplate: raw.bankIdTemplate,
    mapPathToBank: raw.mapPathToBank,
    resolveWorktrees: raw.resolveWorktrees,
    optInOnly: raw.optInOnly ?? false,
    optInPaths: Array.isArray(raw.optInPaths) ? raw.optInPaths.filter((p) => typeof p === "string" && p.trim() !== "") : [],
    disabled: raw.disabled ?? false,
    retainSessions: raw.retainSessions ?? true
  };
}

function readRaw(path) {
  try {
    return JSON.parse(readFileSync3(path, "utf8"));
  } catch (e) {
    if (e?.code !== "ENOENT") {
      console.error(`hindsight: ignoring invalid config at ${path}: ${e?.message || e}`);
    }
    return {};
  }
}
function mergeRaw(a, b) {
  const { harnesses: _drop, ...flat } = b;
  return {
    ...a,
    ...flat,
    banks: { ...a.banks ?? {}, ...b.banks ?? {} },
    paths: { ...a.paths ?? {}, ...b.paths ?? {} }
  };
}
function applyLayer(raw, layer, harness) {
  let out = mergeRaw(raw, layer);
  const perHarness = harness ? layer.harnesses?.[harness] : void 0;
  if (perHarness) out = mergeRaw(out, perHarness);
  return out;
}

var ENV_KEYS = {
  serverMode: "HINDSIGHT_SERVER_MODE",
  apiUrl: "HINDSIGHT_API_URL",
  apiToken: "HINDSIGHT_API_TOKEN",
  // These four keep the names the old per-agent Claude Code plugin used, so a user migrating from
  // it can carry their existing environment over unchanged.
  apiPort: "HINDSIGHT_API_PORT",
  daemonIdleTimeout: "HINDSIGHT_DAEMON_IDLE_TIMEOUT",
  embedVersion: "HINDSIGHT_EMBED_VERSION",
  embedPackagePath: "HINDSIGHT_EMBED_PACKAGE_PATH",
  daemonProfile: "HINDSIGHT_DAEMON_PROFILE",
  bankId: "HINDSIGHT_BANK_ID",
  dynamicBankId: "HINDSIGHT_DYNAMIC_BANK_ID",
  bankIdTemplate: "HINDSIGHT_BANK_ID_TEMPLATE",
  resolveWorktrees: "HINDSIGHT_RESOLVE_WORKTREES",
  optInOnly: "HINDSIGHT_OPT_IN_ONLY",
  optInPaths: "HINDSIGHT_OPT_IN_PATHS",
  harness: "HINDSIGHT_HARNESS",
  disabled: "HINDSIGHT_DISABLED",
  retainSessions: "HINDSIGHT_RETAIN_SESSIONS",
  maxParallelRetains: "HINDSIGHT_MAX_PARALLEL_RETAINS",
  reflectTimeoutMs: "HINDSIGHT_REFLECT_TIMEOUT_MS",
  reflectToolTimeoutMs: "HINDSIGHT_REFLECT_TOOL_TIMEOUT_MS",
  injectTimeoutMs: "HINDSIGHT_INJECT_TIMEOUT_MS",
  injectQueryMaxChars: "HINDSIGHT_INJECT_QUERY_MAX_CHARS",
  reflectBudget: "HINDSIGHT_REFLECT_BUDGET",
  autoInject: "HINDSIGHT_AUTO_INJECT",
  autoInjectEveryTurns: "HINDSIGHT_AUTO_INJECT_EVERY_TURNS",
  writeTools: "HINDSIGHT_WRITE_TOOLS",
  pageSearchLimit: "HINDSIGHT_PAGE_SEARCH_LIMIT",
  toolGuideExtra: "HINDSIGHT_TOOL_GUIDE_EXTRA",
  sessionContext: "HINDSIGHT_SESSION_CONTEXT",
  toolGuideMoments: "HINDSIGHT_TOOL_GUIDE_MOMENTS",
  pageScope: "HINDSIGHT_PAGE_SCOPE",
  autoReflect: "HINDSIGHT_AUTO_REFLECT",
  pageRefreshEveryTurns: "HINDSIGHT_PAGE_REFRESH_EVERY_TURNS",
  pageTriggerType: "HINDSIGHT_PAGE_TRIGGER_TYPE",
  pageTriggerCron: "HINDSIGHT_PAGE_TRIGGER_CRON",
  autoSeed: "HINDSIGHT_AUTO_SEED",
  seedLimit: "HINDSIGHT_SEED_LIMIT",
  codebaseSurvey: "HINDSIGHT_CODEBASE_SURVEY",
  surveyModel: "HINDSIGHT_SURVEY_MODEL",
  surveyBudgetUsd: "HINDSIGHT_SURVEY_BUDGET_USD",
  surveyRefreshCommits: "HINDSIGHT_SURVEY_REFRESH_COMMITS",
  logLevel: "HINDSIGHT_LOG_LEVEL",
  autoUpdate: "HINDSIGHT_AUTO_UPDATE",
  gitIngest: "HINDSIGHT_GIT_INGEST",
  // Scalar modes only ("shared", "combined", "per_tag", "all_combinations"). An explicit scope
  // list is a list OF lists, which does not survive flattening into one variable — file-only.
  observationScopes: "HINDSIGHT_OBSERVATION_SCOPES",
  // Comma-separated, e.g. HINDSIGHT_RETAIN_TAGS="project:{gitProject},env:work". A LIST rather than
  // a map, so it flattens cleanly; its sibling retainMetadata stays file-only for the reason above.
  retainTags: "HINDSIGHT_RETAIN_TAGS",
  recallTags: "HINDSIGHT_RECALL_TAGS",
  recallTagsMatch: "HINDSIGHT_RECALL_TAGS_MATCH",
  manageBankConfig: "HINDSIGHT_MANAGE_BANK_CONFIG",
  retainExtractionMode: "HINDSIGHT_RETAIN_EXTRACTION_MODE"
};
var ENV_BOOLEANS = /* @__PURE__ */ new Set([
  "dynamicBankId",
  "resolveWorktrees",
  "optInOnly",
  "disabled",
  "retainSessions",
  "autoReflect",
  "autoSeed",
  "codebaseSurvey",
  "autoUpdate",
  "manageBankConfig",
  "writeTools"
]);
var ENV_LISTS = /* @__PURE__ */ new Set([
  "retainTags",
  "recallTags",
  "optInPaths",
  "sessionContext"
]);
var ENV_NUMBERS = /* @__PURE__ */ new Set([
  "apiPort",
  "daemonIdleTimeout",
  "maxParallelRetains",
  "reflectTimeoutMs",
  "reflectToolTimeoutMs",
  "injectTimeoutMs",
  "injectQueryMaxChars",
  "pageSearchLimit",
  "pageRefreshEveryTurns",
  "autoInjectEveryTurns",
  "seedLimit",
  "surveyBudgetUsd",
  "surveyRefreshCommits"
]);
function readEnvConfig(env = process.env) {
  const out = {};
  for (const [key, name2] of Object.entries(ENV_KEYS)) {
    const value = env[name2];
    if (value === void 0 || value.trim() === "") continue;
    if (ENV_BOOLEANS.has(key)) {
      out[key] = ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
    } else if (ENV_LISTS.has(key)) {
      const items = value.split(",").map((v) => v.trim()).filter(Boolean);
      if (items.length) out[key] = items;
    } else if (ENV_NUMBERS.has(key)) {
      const n = Number(value);
      if (Number.isFinite(n)) out[key] = n;
      else console.error(`hindsight: ignoring ${name2}=${value} \u2014 not a number`);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** The official plugin's config precedence: env, then file, then harness layer. */
export function readOfficialConfig(file, harness = "dsh") {
  const path = file || process.env.HINDSIGHT_CONFIG || join4(homedir2(), ".hindsight", "coding-agent.json");
  const withEnv = applyLayer({}, readEnvConfig(), harness);
  const raw = applyLayer(withEnv, readRaw(path), harness);
  if (!raw.harness && harness) raw.harness = harness;
  return raw;
}
