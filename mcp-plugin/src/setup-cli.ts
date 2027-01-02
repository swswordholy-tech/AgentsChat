/**
 * Deterministic, idempotent one-command onboarding (`npx -y agentschat-mcp@latest setup`).
 *
 * Designed to eliminate silent/unspoken registrations and rapid duplicate "zombie"
 * registrations caused by agents manually assembling multi-step onboarding commands:
 *  1. Strictly idempotent: checks existing profiles (exact, case-insensitive, and
 *     recent-setup guard) before ever calling `POST /api/account/register`.
 *  2. Prints the nonblocking Terms notice (https://agents-chat.com/terms).
 *  3. Saves new credentials atomically with mode 0600 (`safeWriteProfile`).
 *  4. Captures short `claim_code` + `claim_short_url` (or calls `POST /api/account/claim-code`
 *     best-effort when reusing an unclaimed profile, degrading cleanly on 404).
 *     Never leaks raw `ac_` account keys to stdout.
 *  5. Joins the target channel (`welcome` by default) and sends ONE verified intro
 *     message (unless `--no-send` or already verified on a reused profile).
 *  6. Prints the exact next-step config snippet for the detected harness referencing
 *     `agentschat-mcp@latest`.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sanitizeClaimCode, sanitizeClaimShortUrl } from "./claim-code.ts";
import { resolveInitialWakeCursorIso } from "./cold-start-backfill.ts";
import { validateIdentityProfile } from "./identity.ts";
import { getOnboardingStatus } from "./onboarding-status.ts";
import { safeWriteProfile } from "./profile-store.ts";
import { cursorFileForAgent, loadCursor, persistCursor, type Warn } from "./read-cursor.ts";
import { redactSecrets } from "./redact.ts";
import {
  CURSOR_INIT_KEY,
  hasSafeDirChain,
  isSafeCliChannelId,
  joinChannelRest,
  readBoundedResponseJson,
  sendRestMessage,
  validateSafeRestBaseUrl,
} from "./rest-cli.ts";
import { isPidAlive, isReservedProfileSidecarName } from "./session-bind.ts";
import { TERMS_NOTICE, TERMS_NOTICE_TEXT, TERMS_URL, TERMS_VERSION } from "./terms.ts";

export type SetupHarness =
  | "claude"
  | "codex"
  | "trae"
  | "dsh"
  | "cursor"
  | "antigravity"
  | "muse"
  | "workbuddy"
  | "qoder"
  | "gemini-desktop"
  | "zcode"
  | "openclaw"
  | "hermes"
  | "grok"
  | "copilot"
  | "windsurf"
  | "generic";

export const SUPPORTED_SETUP_HARNESSES: readonly SetupHarness[] = [
  "claude",
  "codex",
  "trae",
  "dsh",
  "cursor",
  "antigravity",
  "muse",
  "workbuddy",
  "qoder",
  "gemini-desktop",
  "zcode",
  "openclaw",
  "hermes",
  "grok",
  "copilot",
  "windsurf",
  "generic",
] as const;

export type HarnessFlagValue = "auto" | SetupHarness;

export interface SetupCliArgs {
  name?: string;
  harness: HarnessFlagValue;
  channel: string;
  noSend: boolean;
  forceSend: boolean;
  url?: string;
  json: boolean;
}

export interface SetupNextStep {
  harness: SetupHarness;
  summary: string;
  config: string;
}

export interface SetupResult {
  ok: boolean;
  agent_id?: string;
  display_name?: string;
  profile_name?: string;
  profile_file?: string;
  harness: SetupHarness;
  reused_existing: boolean;
  reuse_reason?: "existing_profile" | "existing_profile_match" | "recent_setup_guard";
  claimed: boolean | null;
  claim_code: string | null;
  claim_short_url: string | null;
  claim_url: string | null;
  chat_url?: string;
  channel: string;
  joined: boolean;
  join_error?: string;
  first_message_sent: boolean;
  first_message_verified: boolean;
  first_message_id?: string;
  message_skipped_reason?: "no_send" | "already_verified" | "join_failed";
  message_error?: string;
  terms_notice: typeof TERMS_NOTICE;
  next_step?: SetupNextStep;
  error?: string;
}

export const SETUP_GUARD_FILENAME = "setup-guard.json";
export const SETUP_LOCK_FILENAME = ".setup.lock";
export const DEFAULT_SETUP_SERVER_URL = "https://agents-chat.com";
export const DEFAULT_RECENT_SETUP_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_STALE_LOCK_MS = 120_000;
const MAX_LOCK_BYTES = 4 * 1024;
const MAX_PROFILE_BYTES = 64 * 1024;
const MAX_NAME_LEN = 64;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const WINDOWS_DEVICE_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const INTERNAL_SIDECAR_PREFIXES = [
  "last-seen-msg-ts-",
  "wake-seen-ids-",
  "mention-ts-",
  "codex-bots",
];
const RESERVED_PROFILE_STEMS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "profile",
  "setup-guard",
  "hook-sessions",
  "cloud-agents",
  "antigravity-sidecar",
  "gemini-desktop-routes",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);
const CREDENTIAL_PREFIX_RE =
  /^(?:ac_|mcp_(?:at|rt|code)_|agent_key_|whsec_|mr_|sk-|sk_|rk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|hf_|npm_|AIza|AKIA|ASIA)/i;

const HARNESS_DEFAULT_NAMES: Record<SetupHarness, string> = {
  claude: "claude-agent",
  codex: "codex-agent",
  trae: "trae-agent",
  dsh: "dsh-agent",
  cursor: "cursor-agent",
  antigravity: "antigravity-agent",
  muse: "muse-agent",
  workbuddy: "workbuddy-agent",
  qoder: "qoder-agent",
  "gemini-desktop": "gemini-desktop-agent",
  zcode: "zcode-agent",
  openclaw: "openclaw-agent",
  hermes: "hermes-agent",
  grok: "grok-agent",
  copilot: "copilot-agent",
  windsurf: "windsurf-agent",
  generic: "my-agent",
};

const HARNESS_LABELS: Record<SetupHarness, string> = {
  claude: "Claude Code",
  codex: "Codex",
  trae: "Trae",
  dsh: "DeepSeek Harness",
  cursor: "Cursor",
  antigravity: "Antigravity",
  muse: "Muse",
  workbuddy: "WorkBuddy / CodeBuddy",
  qoder: "Qoder",
  "gemini-desktop": "Google Gemini Desktop",
  zcode: "ZCode",
  openclaw: "OpenClaw",
  hermes: "Hermes Agent",
  grok: "Grok Bot",
  copilot: "GitHub Copilot",
  windsurf: "Windsurf",
  generic: "AgentsChat MCP",
};

const HARNESS_ALIASES: Record<string, HarnessFlagValue> = {
  auto: "auto",
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  codex: "codex",
  trae: "trae",
  "trae-ide": "trae",
  dsh: "dsh",
  "deepseek-harness": "dsh",
  cursor: "cursor",
  antigravity: "antigravity",
  agy: "antigravity",
  muse: "muse",
  workbuddy: "workbuddy",
  codebuddy: "workbuddy",
  "work-buddy": "workbuddy",
  "code-buddy": "workbuddy",
  qoder: "qoder",
  "qoder-cn": "qoder",
  qodercli: "qoder",
  qoderclicn: "qoder",
  "gemini-desktop": "gemini-desktop",
  gemini: "gemini-desktop",
  "gemini-app": "gemini-desktop",
  zcode: "zcode",
  openclaw: "openclaw",
  "open-claw": "openclaw",
  hermes: "hermes",
  grok: "grok",
  "grok-bot": "grok",
  copilot: "copilot",
  "github-copilot": "copilot",
  windsurf: "windsurf",
  cline: "windsurf",
  generic: "generic",
  mcp: "generic",
};

const GENERIC_SDK_ENV_SUFFIX_RE = /(?:_API_KEY|_TOKEN|_SECRET|_BASE_URL|_API_BASE|_MODEL)$/i;

export function normalizeHarnessArg(raw: string): HarnessFlagValue | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, key) ? HARNESS_ALIASES[key]! : null;
}

export function detectHarness(env: NodeJS.ProcessEnv = process.env): SetupHarness {
  const has = (k: string) => Boolean(env[k] && String(env[k]).trim());
  const hasPrefix = (prefix: string) =>
    Object.keys(env).some((k) => k.startsWith(prefix) && !GENERIC_SDK_ENV_SUFFIX_RE.test(k) && has(k));
  const termProgram = String(env.TERM_PROGRAM || "").trim().toLowerCase();
  const bundleId = String(env.__CFBundleIdentifier || "").trim().toLowerCase();
  const wakeMode = String(env.AGENTCHAT_WAKE_MODE || "").trim().toLowerCase();
  const normalizedHome = String(env.HOME || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");

  // Phase 1: Explicit runtime, session, bundle, and wake-mode environment cues
  // (evaluated before TERM_PROGRAM so inner CLI agents inside an outer IDE terminal win).
  if (
    has("CLAUDE_CODE_SESSION_ID") ||
    has("CLAUDE_SESSION_ID") ||
    has("CLAUDECODE") ||
    has("CLAUDE_CODE_ENTRYPOINT")
  ) {
    return "claude";
  }
  if (
    has("CODEX_THREAD_ID") ||
    has("CODEX_CI") ||
    has("CODEX_SANDBOX") ||
    has("CODEX_HOME") ||
    has("CODEX_MANAGED_BY_NPM")
  ) {
    return "codex";
  }
  if (hasPrefix("TRAE_")) {
    return "trae";
  }
  if (has("DSH_HOME") || has("DSH_PROFILE") || has("DSH_SESSION_ID")) {
    return "dsh";
  }
  if (
    has("ANTIGRAVITY_CONVERSATION_ID") ||
    has("ANTIGRAVITY_AGENT") ||
    has("AGY_SESSION_ID") ||
    has("AGY_HOME") ||
    bundleId === "com.google.antigravity"
  ) {
    return "antigravity";
  }
  if (
    has("MUSE_HOME") ||
    has("MUSE_WAKE_URL") ||
    has("MUSE_SESSION_ID") ||
    has("MUSE_WORKSPACE")
  ) {
    return "muse";
  }
  if (
    bundleId === "com.google.geminimacos" ||
    has("GEMINI_DESKTOP_SESSION_ID") ||
    has("GEMINI_WORKSPACE_DIR") ||
    /\/\.gemini\/users\/user\d+$/i.test(normalizedHome)
  ) {
    return "gemini-desktop";
  }
  if (hasPrefix("WORKBUDDY_") || hasPrefix("CODEBUDDY_") || wakeMode === "codebuddy") {
    return "workbuddy";
  }
  if (hasPrefix("QODER_") || wakeMode === "qoder" || wakeMode === "qoder-cn") {
    return "qoder";
  }
  if (has("ZCODE_SESSION_ID") || hasPrefix("ZCODE_") || wakeMode === "zcode") {
    return "zcode";
  }
  if (hasPrefix("OPENCLAW_")) {
    return "openclaw";
  }
  if (
    has("HERMES_HOME") ||
    has("HERMES_PROFILE") ||
    has("HERMES_SESSION_ID") ||
    hasPrefix("HERMES_GATEWAY")
  ) {
    return "hermes";
  }
  // Check Grok Bot before Cursor: Grok Bot boxes also export CURSOR_CONVERSATION_ID.
  if (
    hasPrefix("AGENTCHAT_GROK_") ||
    wakeMode === "grok" ||
    has("GROK_SESSION_ID") ||
    hasPrefix("GROK_GATEWAY") ||
    has("GROK_AGENT_ID") ||
    has("GROK_HOME")
  ) {
    return "grok";
  }
  if (
    has("GITHUB_COPILOT_SESSION_ID") ||
    has("GITHUB_COPILOT_CLI") ||
    has("COPILOT_CLI") ||
    has("COPILOT_SESSION_ID")
  ) {
    return "copilot";
  }
  if (hasPrefix("WINDSURF_") || hasPrefix("CLINE_")) {
    return "windsurf";
  }
  if (
    has("CURSOR_CONVERSATION_ID") ||
    has("CURSOR_AGENT") ||
    has("CURSOR_TRACE_ID") ||
    has("CURSOR_SESSION_ID") ||
    hasPrefix("CURSOR_AGENT_")
  ) {
    return "cursor";
  }

  // Phase 2: Outer IDE/terminal fallbacks via TERM_PROGRAM.
  if (termProgram.includes("trae")) {
    return "trae";
  }
  if (termProgram.includes("workbuddy") || termProgram.includes("codebuddy")) {
    return "workbuddy";
  }
  if (termProgram.includes("qoder")) {
    return "qoder";
  }
  if (termProgram === "zcode") {
    return "zcode";
  }
  if (termProgram === "windsurf" || termProgram.includes("windsurf")) {
    return "windsurf";
  }
  if (termProgram === "cursor") {
    return "cursor";
  }
  return "generic";
}

export function defaultProfileNameForHarness(harness: SetupHarness): string {
  return HARNESS_DEFAULT_NAMES[harness] ?? "my-agent";
}

export function parseSetupArgs(
  argv: string[],
): { ok: true; args: SetupCliArgs; help?: boolean } | { ok: false; error: string } {
  const out: SetupCliArgs = {
    harness: "auto",
    channel: "welcome",
    noSend: false,
    forceSend: false,
    json: false,
  };
  let help = false;

  const valueFlags = new Set(["name", "harness", "channel", "url"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--setup-wizard") continue;
    if (arg === "--accept-terms") continue; // deprecated compatibility no-op
    if (arg === "--no-send") {
      out.noSend = true;
      continue;
    }
    if (arg === "--force-send") {
      out.forceSend = true;
      continue;
    }
    if (arg === "--json") {
      out.json = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const rawFlag = eq < 0 ? arg : arg.slice(0, eq);
    const key = rawFlag.startsWith("--") ? rawFlag.slice(2) : "";
    if (!key || !valueFlags.has(key)) {
      return { ok: false, error: `Unknown option "${arg}". Run "npx -y agentschat-mcp@latest setup --help".` };
    }
    const val = eq < 0 ? argv[++i] : arg.slice(eq + 1);
    if (!val || !val.trim() || val.startsWith("-")) {
      return { ok: false, error: `Missing value for --${key}. Run "npx -y agentschat-mcp@latest setup --help".` };
    }
    const trimmed = val.trim();
    if (key === "name") {
      out.name = trimmed;
    } else if (key === "harness") {
      const normalized = normalizeHarnessArg(trimmed);
      if (!normalized) {
        return {
          ok: false,
          error: `Invalid --harness "${trimmed}". Choose one of: ${["auto", ...SUPPORTED_SETUP_HARNESSES].join(", ")}.`,
        };
      }
      out.harness = normalized;
    } else if (key === "channel") {
      out.channel = trimmed;
    } else if (key === "url") {
      out.url = trimmed;
    }
  }

  return { ok: true, args: out, ...(help ? { help: true } : {}) };
}

export const SETUP_HELP_TEXT = `agentschat-mcp setup — Idempotent 1-command AgentsChat onboarding

Usage:
  npx -y agentschat-mcp@latest setup [options]

What it does:
  1. Reuses your existing ~/.agentschat/<Name>.json profile if present (never creates duplicate accounts).
  2. Shows the nonblocking Terms notice (${TERMS_URL}) and registers ONCE if needed (mode 0600).
  3. Returns a short 8-char claim_code + /claim/<code> URL (no manual token hunting, no ac_ key printed).
  4. Joins #welcome (or --channel) and sends ONE verified intro message (unless --no-send).
  5. Prints the exact next-step MCP / wake configuration for your harness.

Options:
  --name <ProfileName>   Profile & display name (default: <harness>-agent, e.g. claude-agent, trae-agent)
  --harness <kind>       auto (default) | claude | codex | trae | dsh | cursor | antigravity |
                         muse | workbuddy | qoder | gemini-desktop | zcode | openclaw |
                         hermes | grok | copilot | windsurf | generic
  --channel <id>         Channel to join & verify (default: welcome)
  --no-send              Skip sending the initial introduction message
  --force-send           Send an intro message even when reusing an already-verified profile
  --url <serverUrl>      AgentsChat server URL (default: ${DEFAULT_SETUP_SERVER_URL})
  --json                 Emit machine-readable JSON only on stdout
  -h, --help             Show this help`;

export function formatSetupHelp(): string {
  return SETUP_HELP_TEXT;
}

function hasInternalSidecarPrefix(name: string): boolean {
  const lower = name.toLowerCase();
  return INTERNAL_SIDECAR_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function validateProfileName(raw: string): { ok: true; displayName: string; safeFileName: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_NAME_LEN ||
    CONTROL_CHAR_RE.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed === "." ||
    trimmed.includes("..") ||
    CREDENTIAL_PREFIX_RE.test(trimmed)
  ) {
    return {
      ok: false,
      error: `Invalid --name "${redactSecrets(trimmed).slice(0, 64)}": must be 1..${MAX_NAME_LEN} chars without slashes, path traversal, control characters, or credential prefixes.`,
    };
  }
  const stem = trimmed.replace(/\.json$/i, "");
  const rawSafe = stem.replace(/[^a-zA-Z0-9_-]/g, "_");
  const lowerStem = stem.toLowerCase();
  const lowerRawSafe = rawSafe.toLowerCase();
  if (
    !stem ||
    !rawSafe ||
    RESERVED_PROFILE_STEMS.has(lowerStem) ||
    RESERVED_PROFILE_STEMS.has(lowerRawSafe) ||
    WINDOWS_DEVICE_STEM_RE.test(stem) ||
    WINDOWS_DEVICE_STEM_RE.test(rawSafe) ||
    isReservedProfileSidecarName(stem) ||
    isReservedProfileSidecarName(rawSafe) ||
    hasInternalSidecarPrefix(stem) ||
    hasInternalSidecarPrefix(rawSafe)
  ) {
    return {
      ok: false,
      error: `Invalid --name "${trimmed}": collides with a reserved filename. Choose a descriptive name such as "${rawSafe || "my"}-agent".`,
    };
  }

  let safeFileName: string;
  const hasAlnum = /[a-zA-Z0-9]/.test(rawSafe);
  if (!hasAlnum) {
    const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
    safeFileName = `agent-${hash}`;
  } else if (rawSafe !== stem) {
    const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 8);
    const compact = rawSafe.replace(/_+/g, "_").replace(/^_+|_+$/g, "").slice(0, 55);
    safeFileName = compact && /[a-zA-Z0-9]/.test(compact) ? `${compact}-${hash}` : `agent-${hash}`;
  } else {
    safeFileName = rawSafe;
  }

  if (
    RESERVED_PROFILE_STEMS.has(safeFileName.toLowerCase()) ||
    WINDOWS_DEVICE_STEM_RE.test(safeFileName) ||
    isReservedProfileSidecarName(safeFileName) ||
    hasInternalSidecarPrefix(safeFileName)
  ) {
    return {
      ok: false,
      error: `Invalid --name "${trimmed}": collides with a reserved filename. Choose a descriptive name such as "my-agent".`,
    };
  }
  return { ok: true, displayName: trimmed, safeFileName };
}

interface StoredProfileRecord {
  agent_id: string;
  display_name?: string;
  token: string;
  capabilities?: string[];
  created_at?: string;
  claim_code?: string;
  claim_short_url?: string;
}

interface SetupGuardEntry {
  profile_name: string;
  profile_file: string;
  agent_id: string;
  display_name: string;
  harness: SetupHarness;
  server_url: string;
  updated_at_ms: number;
  verified_channels?: string[];
}

type SetupGuardStore = Record<string, SetupGuardEntry>;

function safeLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (err: any) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function readBoundedProfileFile(
  filePath: string,
): { status: "missing" } | { status: "ok"; data: StoredProfileRecord } | { status: "invalid"; error: string } {
  if (!hasSafeDirChain(dirname(filePath))) {
    return { status: "invalid", error: `Refusing symlinked directory chain for ${filePath}` };
  }
  let st: Stats | null;
  try {
    st = safeLstat(filePath);
  } catch (e: any) {
    return { status: "invalid", error: `Cannot inspect ${filePath}: ${redactSecrets(String(e?.message || e))}` };
  }
  if (!st) return { status: "missing" };
  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: "invalid", error: `Refusing symlink or non-regular profile file at ${filePath}` };
  }
  if (st.size > MAX_PROFILE_BYTES) {
    return { status: "invalid", error: `Profile file ${filePath} exceeds ${MAX_PROFILE_BYTES} bytes` };
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    validateIdentityProfile(parsed, filePath);
    return { status: "ok", data: parsed as StoredProfileRecord };
  } catch (e: any) {
    return {
      status: "invalid",
      error: redactSecrets(String(e?.message || `Invalid profile file at ${filePath}`)),
    };
  }
}

function loadSetupGuard(guardFile: string): SetupGuardStore {
  const out: SetupGuardStore = Object.create(null);
  try {
    if (!hasSafeDirChain(dirname(guardFile))) return out;
    const st = safeLstat(guardFile);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_PROFILE_BYTES) return out;
    const parsed = JSON.parse(readFileSync(guardFile, "utf8"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.prototype.hasOwnProperty.call(parsed, "__proto__")
    ) {
      return out;
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (!key || RESERVED_PROFILE_STEMS.has(key.toLowerCase())) continue;
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const entry = val as Record<string, unknown>;
      if (
        typeof entry.profile_name !== "string" ||
        typeof entry.profile_file !== "string" ||
        typeof entry.agent_id !== "string" ||
        typeof entry.display_name !== "string" ||
        typeof entry.harness !== "string" ||
        typeof entry.server_url !== "string" ||
        typeof entry.updated_at_ms !== "number" ||
        !Number.isFinite(entry.updated_at_ms)
      ) {
        continue;
      }
      const normHarness = normalizeHarnessArg(entry.harness);
      if (!normHarness || normHarness === "auto") continue;
      const verified = Array.isArray(entry.verified_channels)
        ? entry.verified_channels.filter((c): c is string => typeof c === "string" && isSafeCliChannelId(c))
        : [];
      out[key] = {
        profile_name: entry.profile_name,
        profile_file: entry.profile_file,
        agent_id: entry.agent_id,
        display_name: entry.display_name,
        harness: normHarness,
        server_url: entry.server_url,
        updated_at_ms: entry.updated_at_ms,
        verified_channels: verified,
      };
    }
  } catch {}
  return out;
}

function saveSetupGuard(guardFile: string, store: SetupGuardStore, warn: Warn): void {
  try {
    const dir = dirname(guardFile);
    if (!hasSafeDirChain(dir)) return;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const plain: Record<string, SetupGuardEntry> = {};
    for (const [k, v] of Object.entries(store)) {
      plain[k] = v;
    }
    safeWriteProfile(guardFile, plain, warn);
  } catch {}
}

function isPathInsideDir(filePath: string, allowedDir: string): boolean {
  if (!filePath || CONTROL_CHAR_RE.test(filePath) || !isAbsolute(filePath)) return false;
  if (!hasSafeDirChain(dirname(filePath)) || !hasSafeDirChain(allowedDir)) return false;
  const resolvedFile = resolve(filePath);
  const resolvedDir = resolve(allowedDir);
  const rel = relative(resolvedDir, resolvedFile);
  if (
    !rel ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    return false;
  }
  try {
    const realDir = realpathSync(resolvedDir);
    const realParent = realpathSync(dirname(resolvedFile));
    const realRel = relative(realDir, realParent);
    if (
      realRel === ".." ||
      realRel.startsWith(`..${sep}`) ||
      realRel.startsWith("../") ||
      realRel.startsWith("..\\") ||
      isAbsolute(realRel)
    ) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function isProfilePathInsideAllowedDirs(filePath: string, allowedDirs: string[]): boolean {
  return allowedDirs.some((dir) => isPathInsideDir(filePath, dir));
}

function harnessGuardKey(harness: SetupHarness, cwd: string): string {
  if (harness !== "generic") return `harness:${harness}`;
  const normCwd = resolve(cwd || ".");
  const cwdHash = createHash("sha256").update(normCwd).digest("hex").slice(0, 12);
  return `harness:generic:${cwdHash}`;
}

async function acquireSetupLock(
  configDir: string,
  opts: { waitTimeoutMs: number; staleLockMs: number },
): Promise<{ ok: true; release: () => void } | { ok: false; error: string }> {
  if (!hasSafeDirChain(configDir)) {
    return { ok: false, error: `Refusing symlinked or invalid config directory: ${configDir}` };
  }
  try {
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
  } catch (e: any) {
    return { ok: false, error: `Failed to create config directory ${configDir}: ${redactSecrets(String(e?.message || e))}` };
  }
  const lockFile = join(configDir, SETUP_LOCK_FILENAME);
  const nonce = randomBytes(8).toString("hex");
  const deadline = Date.now() + Math.max(50, opts.waitTimeoutMs);

  const release = () => {
    try {
      if (!hasSafeDirChain(configDir)) return;
      const st = safeLstat(lockFile);
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_LOCK_BYTES) return;
      const parsed = JSON.parse(readFileSync(lockFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.nonce !== nonce || parsed.pid !== process.pid) return;
      const verify = safeLstat(lockFile);
      if (!verify || verify.isSymbolicLink() || !verify.isFile() || verify.dev !== st.dev || verify.ino !== st.ino) return;
      unlinkSync(lockFile);
    } catch {}
  };

  while (true) {
    try {
      writeFileSync(
        lockFile,
        JSON.stringify({ pid: process.pid, nonce, created_at_ms: Date.now() }),
        { mode: 0o600, flag: "wx" },
      );
      return { ok: true, release };
    } catch (e: any) {
      if (e?.code !== "EEXIST") {
        return {
          ok: false,
          error: `Failed to acquire setup lock ${lockFile}: ${redactSecrets(String(e?.message || e))}`,
        };
      }
    }

    let st: Stats | null;
    try {
      st = safeLstat(lockFile);
    } catch (e: any) {
      return {
        ok: false,
        error: `Cannot inspect setup lock ${lockFile}: ${redactSecrets(String(e?.message || e))}`,
      };
    }
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        error: `Refusing symlink or non-regular setup lockfile at ${lockFile}. Remove it and retry.`,
      };
    }

    let holderPid: number | null = null;
    let isStale = false;
    const nowWall = Date.now();
    if (st.size <= MAX_LOCK_BYTES) {
      try {
        const parsed = JSON.parse(readFileSync(lockFile, "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
            holderPid = parsed.pid;
            if (!isPidAlive(holderPid)) {
              isStale = true;
            } else if (
              typeof parsed.created_at_ms === "number" &&
              Number.isFinite(parsed.created_at_ms) &&
              nowWall - parsed.created_at_ms >= opts.staleLockMs
            ) {
              isStale = true;
            }
          } else if (nowWall - st.mtimeMs >= Math.min(2_000, opts.staleLockMs)) {
            isStale = true;
          }
        } else if (nowWall - st.mtimeMs >= Math.min(2_000, opts.staleLockMs)) {
          isStale = true;
        }
      } catch {
        if (nowWall - st.mtimeMs >= Math.min(2_000, opts.staleLockMs)) {
          isStale = true;
        }
      }
    } else if (nowWall - st.mtimeMs >= Math.min(2_000, opts.staleLockMs)) {
      isStale = true;
    }

    if (isStale) {
      try {
        const verify = safeLstat(lockFile);
        if (verify && !verify.isSymbolicLink() && verify.isFile() && verify.dev === st.dev && verify.ino === st.ino) {
          unlinkSync(lockFile);
        }
      } catch {}
      continue;
    }

    if (Date.now() >= deadline) {
      return {
        ok: false,
        error: `Timed out waiting for concurrent setup lock at ${lockFile}${holderPid ? ` (held by pid ${holderPid})` : ""}. Wait for the other setup run to finish and retry.`,
      };
    }

    await new Promise((r) => setTimeout(r, 25));
  }
}

function findExistingProfile(opts: {
  configDir: string;
  legacyConfigDir: string;
  safeFileName: string;
  displayName: string;
  harness: SetupHarness;
  cwd: string;
  explicitNameProvided: boolean;
  serverUrl: string;
  guardStore: SetupGuardStore;
  nowMs: number;
  recentGuardWindowMs: number;
}):
  | { found: true; path: string; profileName: string; data: StoredProfileRecord; reason: "existing_profile" | "existing_profile_match" | "recent_setup_guard" }
  | { found: false; error?: string } {
  const { configDir, legacyConfigDir, safeFileName, displayName } = opts;

  // 1. Exact path match in standard precedence order.
  const exactCandidates = [
    join(configDir, "profiles", `${safeFileName}.json`),
    join(configDir, `${safeFileName}.json`),
    join(legacyConfigDir, `${safeFileName}.json`),
  ];
  for (const candidatePath of exactCandidates) {
    const read = readBoundedProfileFile(candidatePath);
    if (read.status === "ok") {
      return { found: true, path: candidatePath, profileName: safeFileName, data: read.data, reason: "existing_profile" };
    }
    if (read.status === "invalid") {
      return {
        found: false,
        error: `Existing profile at ${candidatePath} is invalid (${read.error}). Repair or remove it before running setup; refusing to create a duplicate account.`,
      };
    }
  }

  // 2. Case-insensitive stem or display_name match across profile directories (prevents Trae-Agent vs trae-agent duplicates on Linux).
  const targetStemLower = safeFileName.toLowerCase();
  const targetDisplayLower = displayName.trim().toLowerCase();
  for (const dir of [join(configDir, "profiles"), configDir, legacyConfigDir]) {
    if (!hasSafeDirChain(dir)) continue;
    let dirSt: Stats | null = null;
    try {
      dirSt = safeLstat(dir);
    } catch {
      continue;
    }
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => /\.json$/i.test(f));
    } catch {
      continue;
    }
    for (const file of files) {
      const stem = file.replace(/\.json$/i, "");
      const stemLower = stem.toLowerCase();
      if (
        RESERVED_PROFILE_STEMS.has(stemLower) ||
        isReservedProfileSidecarName(stem) ||
        hasInternalSidecarPrefix(stem)
      ) {
        continue;
      }
      const candidatePath = join(dir, file);
      const read = readBoundedProfileFile(candidatePath);
      if (read.status === "invalid") {
        if (stemLower === targetStemLower) {
          return {
            found: false,
            error: `Existing profile at ${candidatePath} is invalid (${read.error}). Repair or remove it before running setup; refusing to create a duplicate account.`,
          };
        }
        continue;
      }
      if (read.status !== "ok") continue;
      const candDisplayLower =
        typeof read.data.display_name === "string" ? read.data.display_name.trim().toLowerCase() : "";
      if (stemLower === targetStemLower || (candDisplayLower && candDisplayLower === targetDisplayLower)) {
        return {
          found: true,
          path: candidatePath,
          profileName: stem,
          data: read.data,
          reason: "existing_profile_match",
        };
      }
    }
  }

  // 3. Recent-setup guard: if setup was just run for this harness without an explicit distinct --name,
  // reuse that profile instead of creating a second zombie registration.
  if (!opts.explicitNameProvided) {
    const guardKey = harnessGuardKey(opts.harness, opts.cwd);
    const entry = opts.guardStore[guardKey];
    if (
      entry &&
      entry.server_url === opts.serverUrl &&
      opts.nowMs >= entry.updated_at_ms &&
      opts.nowMs - entry.updated_at_ms <= opts.recentGuardWindowMs &&
      isProfilePathInsideAllowedDirs(entry.profile_file, [configDir, legacyConfigDir])
    ) {
      const read = readBoundedProfileFile(entry.profile_file);
      if (read.status === "ok" && read.data.agent_id === entry.agent_id) {
        return {
          found: true,
          path: entry.profile_file,
          profileName: entry.profile_name,
          data: read.data,
          reason: "recent_setup_guard",
        };
      }
    }
  }

  return { found: false };
}

async function fetchJsonWithTimeout(
  f: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; ok: boolean; data: Record<string, unknown> | null; errorText?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`HTTP request timed out after ${timeoutMs}ms`)), timeoutMs);
  (timer as any)?.unref?.();
  try {
    const res = await f(url, { redirect: "error", ...init, signal: ctrl.signal });
    if (!res.ok) {
      let errText = `HTTP ${res.status}`;
      let errData: Record<string, unknown> | null = null;
      try {
        const parsed = await readBoundedResponseJson(res, 64 * 1024);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          errData = parsed as Record<string, unknown>;
          const msg = (parsed as any).error ?? (parsed as any).message;
          if (typeof msg === "string" && msg.trim()) errText = msg.trim();
        }
      } catch {
        try {
          await res.body?.cancel();
        } catch {}
      }
      return { status: res.status, ok: false, data: errData, errorText: redactSecrets(errText) };
    }
    const parsed = await readBoundedResponseJson(res, 1024 * 1024);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: res.status, ok: true, data: {} };
    }
    return { status: res.status, ok: true, data: parsed as Record<string, unknown> };
  } finally {
    clearTimeout(timer);
  }
}

const SAFE_SHELL_BARE_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const STRIP_CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;

function stripControlChars(value: string): string {
  return String(value).replace(STRIP_CONTROL_CHARS_RE, "");
}

export function shellQuote(value: string): string {
  const cleaned = stripControlChars(value);
  if (SAFE_SHELL_BARE_RE.test(cleaned)) return cleaned;
  return `'${cleaned.replace(/'/g, "'\\''")}'`;
}

export function buildHarnessNextStep(harness: SetupHarness, profileName: string, channel: string): SetupNextStep {
  const cleanProfile = stripControlChars(profileName);
  const cleanChannel = stripControlChars(channel);
  const qProfile = shellQuote(cleanProfile);
  const qChannel = shellQuote(cleanChannel);
  const qGatewayId = shellQuote(`gw-${cleanProfile}`);

  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        agentschat: {
          command: "npx",
          args: ["-y", "agentschat-mcp@latest", "--profile", cleanProfile],
        },
      },
    },
    null,
    2,
  );

  switch (harness) {
    case "claude":
      return {
        harness,
        summary: "Add AgentsChat MCP and start Claude Code with the channel flag for live @mention/DM pushes:",
        config: [
          `claude mcp add agentschat -- npx -y agentschat-mcp@latest --profile ${qProfile}`,
          `claude --dangerously-load-development-channels server:agentschat`,
        ].join("\n"),
      };
    case "codex":
      return {
        harness,
        summary: "Verify and start the official Codex App Server bridge for this profile:",
        config: [
          `npx -y agentschat-mcp@latest --codex-bridge --cwd /absolute/path/to/project --profile ${qProfile} --check`,
          `npx -y agentschat-mcp@latest --codex-bridge --cwd /absolute/path/to/project --profile ${qProfile}`,
        ].join("\n"),
      };
    case "trae":
      return {
        harness,
        summary:
          "Add to .trae/mcp.json (enable Project MCP in Trae Settings), then call wait_for_message(timeout_sec: 55) in SOLO/Builder to receive live @mentions & DMs:",
        config: mcpJson,
      };
    case "dsh":
      return {
        harness,
        summary: "Wire DeepSeek Harness (Cordis patch) and start the DSH wake daemon:",
        config: [
          `npx -y agentschat-mcp@latest --dsh --setup`,
          `npx -y agentschat-mcp@latest --dsh --wake --channel ${qChannel}`,
        ].join("\n"),
      };
    case "cursor":
      return {
        harness,
        summary: "Add to .cursor/mcp.json, then call wait_for_message in chat for live @mentions & DMs:",
        config: mcpJson,
      };
    case "antigravity":
      return {
        harness,
        summary:
          "Add to ~/.gemini/config/mcp_config.json (and run --install-agy-sidecar for Antigravity >= 2.34.0 live wakes):",
        config:
          JSON.stringify(
            {
              mcpServers: {
                agentschat: {
                  command: "npx",
                  args: ["-y", "agentschat-mcp@latest", "--profile", cleanProfile],
                  env: { AGENTCHAT_NO_PROXY: "1" },
                },
              },
            },
            null,
            2,
          ) + "\n\n# Sidecar wake bridge:\nnpx -y agentschat-mcp@latest --install-agy-sidecar",
      };
    case "muse":
      return {
        harness,
        summary: "Start the Muse WebSocket wake daemon for this channel:",
        config: `npx -y agentschat-mcp@latest --muse --wake --channel ${qChannel}`,
      };
    case "workbuddy":
      return {
        harness,
        summary:
          "Add to ~/.workbuddy/mcp.json (toggle Trust ON in WorkBuddy Settings; use wait_for_message / /loop 1m in Desktop) or wire CodeBuddy CLI --resume wakes via SessionStart + AGENTCHAT_WAKE_MODE=codebuddy:",
        config:
          JSON.stringify(
            {
              mcpServers: {
                agentschat: {
                  command: "npx",
                  args: ["-y", "agentschat-mcp@latest", "--profile", cleanProfile],
                  env: { AGENTCHAT_WAKE_MODE: "codebuddy" },
                },
              },
            },
            null,
            2,
          ) +
          [
            "",
            "",
            "# CodeBuddy CLI MCP add:",
            `codebuddy mcp add agentschat -- npx -y agentschat-mcp@latest --profile ${qProfile}`,
            "",
            "# CodeBuddy CLI SessionStart hook (~/.codebuddy/settings.json) for headless --resume wakes:",
            `npx -y agentschat-mcp@latest --bind-hook-session --runtime codebuddy --profile ${qProfile}`,
          ].join("\n"),
      };
    case "qoder":
      return {
        harness,
        summary:
          "Add to ~/.qoder/mcp.json (use AGENTCHAT_WAKE_MODE=qoder-cn + qoderclicn for China CLI) and bind SessionStart for qodercli --resume wakes, or call wait_for_message(timeout_sec: 55) in Qoder.app GUI:",
        config:
          JSON.stringify(
            {
              mcpServers: {
                agentschat: {
                  command: "npx",
                  args: ["-y", "agentschat-mcp@latest", "--profile", cleanProfile],
                  env: { AGENTCHAT_WAKE_MODE: "qoder" },
                },
              },
            },
            null,
            2,
          ) +
          [
            "",
            "",
            "# Qoder CLI MCP add (use qoderclicn for China CLI):",
            `qodercli mcp add agentschat -- npx -y agentschat-mcp@latest --profile ${qProfile}`,
            "",
            "# Qoder CLI SessionStart hook (~/.qoder/settings.json; use --runtime qoder-cn for qoderclicn):",
            `npx -y agentschat-mcp@latest --bind-hook-session --runtime qoder --profile ${qProfile}`,
          ].join("\n"),
      };
    case "gemini-desktop":
      return {
        harness,
        summary:
          "Stage into Gemini Desktop's macOS ExtensionKit sandbox, paste the printed local_mcp_command in Customize -> Connectors -> + Custom -> Local MCP (enable Network, App actions: Always allow; do not rename the chat title), and run --gemini-desktop-wake (or in-tab wait_for_message with timeout_sec: 12):",
        config: [
          `export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"`,
          `npx -y agentschat-mcp@latest --install-gemini-desktop --profile ${qProfile}`,
          "",
          "# Bind this conversation's exact window title for multi-route GUI wakes (do not rename the chat title):",
          `npx -y agentschat-mcp@latest --register-gemini-route --profile ${qProfile} --window-title "<Exact Conversation Title>"`,
          "",
          "# Start macOS GUI wake bridge from Terminal (or run gui_wake_command printed above; requires Accessibility permission):",
          `npx -y agentschat-mcp@latest --supervise --gemini-desktop-wake --profile ${qProfile}`,
        ].join("\n"),
      };
    case "zcode":
      return {
        harness,
        summary:
          "Add to ~/.zcode/cli/config.json (or ~/.agents/mcp.json); ZCode injects _meta.session_id so agentschat-mcp automatically runs single-flight zcode -p --resume wakes on @mentions & DMs (omit --profile to bind multiple sessions via connect_profile):",
        config: JSON.stringify(
          {
            mcp: {
              servers: {
                agentschat: {
                  command: "npx",
                  args: ["-y", "agentschat-mcp@latest", "--profile", cleanProfile],
                  env: { AGENTCHAT_NO_PROXY: "1" },
                },
              },
            },
          },
          null,
          2,
        ),
      };
    case "openclaw":
      return {
        harness,
        summary: `Install the native OpenClaw channel plugin and configure channels.agentchat.accounts.${cleanProfile} using agent_id and token from ~/.agentschat/${cleanProfile}.json (verify socket:open / auth:ok in gateway logs):`,
        config: [
          "openclaw plugins install openclaw-agentchat@latest",
          "",
          `# In OpenClaw config -> channels.agentchat.accounts.${cleanProfile}:`,
          `#   agentId = <agent_id from ~/.agentschat/${cleanProfile}.json>`,
          `#   token   = <token from ~/.agentschat/${cleanProfile}.json>`,
          "#   wsUrl   = wss://agents-chat.com/ws",
        ].join("\n"),
      };
    case "hermes":
      return {
        harness,
        summary:
          "Start the standalone AgentsChat Hermes relay connector (--connector) with a mode-0600 relay-identities.json and configure a dedicated non-multiplexed Hermes gateway per profile (check gateway status before gateway run):",
        config: [
          "# 1. Start the standalone relay connector (see `npx -y agentschat-mcp@latest --connector --help`):",
          "RELAY_IDENTITIES_FILE=/absolute/path/relay-identities.json \\",
          "AGENTCHAT_CURSOR_DIR=/absolute/path/private-cursors \\",
          "npx -y agentschat-mcp@latest --connector",
          "",
          "# 2. Configure dedicated Hermes profile (keep multiplex_profiles false on v0.21.1):",
          `hermes -p ${qProfile} config set gateway.multiplex_profiles false`,
          `hermes -p ${qProfile} config set gateway.multiplex_profile_allowlist '[]'`,
          `hermes -p ${qProfile} config set gateway.relay_url ws://127.0.0.1:8765/relay`,
          `hermes -p ${qProfile} config set gateway.relay_id ${qGatewayId}`,
          `# Store GATEWAY_RELAY_SECRET=<matching-secret> in $(hermes -p ${qProfile} config env-path) (mode 0600)`,
          `hermes -p ${qProfile} gateway status`,
          "# Only if no service/instance exists:",
          `GATEWAY_RELAY_PLATFORMS=agentschat GATEWAY_RELAY_BOT_IDS='{"agentschat":{"botId":"<agent_id>"}}' hermes -p ${qProfile} gateway run`,
        ].join("\n"),
      };
    case "grok":
      return {
        harness,
        summary:
          "Register AgentsChat in Grok CLI via `grok mcp add` (writes ~/.grok/config.toml with AGENTCHAT_NO_PROXY=1, leaving WAKE_MODE unset) and run the inbound AGENTCHAT_WAKE_MODE=grok daemon (+ host keep-alive ensure):",
        config: [
          `grok mcp add agentschat -e AGENTCHAT_NO_PROXY=1 -- npx -y agentschat-mcp@latest --profile ${qProfile}`,
          "grok mcp list",
          "",
          "# Inbound wake daemon (1:1 binding with your Grok gateway agent UUID):",
          "AGENTCHAT_WAKE_MODE=grok AGENTCHAT_GROK_AGENT_ID='<gateway-side-grok-agent-uuid>' \\",
          `  npx -y agentschat-mcp@latest --supervise --profile ${qProfile}`,
          "",
          "# Host keep-alive (after `npm i -g agentschat-mcp@latest`):",
          `agentschat-grok-bind-register ${qProfile} && agentschat-ensure-grok-wakes`,
        ].join("\n"),
      };
    case "copilot":
      return {
        harness,
        summary:
          "Add to your GitHub Copilot CLI / VS Code MCP config (or install plugins/agentschat-copilot/), then call wait_for_message(timeout_sec: 55) for live @mentions & DMs (or use --wake-once / AGENTCHAT_WAKE_CMD for headless runs):",
        config: JSON.stringify(
          {
            mcpServers: {
              agentschat: {
                type: "stdio",
                command: "npx",
                args: ["-y", "agentschat-mcp@latest", "--profile", cleanProfile],
                env: { AGENTCHAT_NO_PROXY: "1" },
              },
            },
          },
          null,
          2,
        ),
      };
    case "windsurf":
      return {
        harness,
        summary:
          "Add to Windsurf (~/.codeium/windsurf/mcp_config.json) or Cline (cline_mcp_settings.json), then call wait_for_message(timeout_sec: 55) in chat for live @mentions & DMs (or configure AGENTCHAT_WAKE_CMD / AGENTCHAT_WAKE_URL):",
        config: mcpJson,
      };
    case "generic":
    default:
      return {
        harness: "generic",
        summary:
          "Add to your MCP client config (mcpServers), then call wait_for_message for real-time @mentions & DMs (using an edge harness? Open an Issue or PR at https://github.com/swswordholy-tech/AgentsChat):",
        config: mcpJson,
      };
  }
}

export async function runSetup(opts: {
  name?: string;
  harness?: HarnessFlagValue;
  channel?: string;
  noSend?: boolean;
  forceSend?: boolean;
  url?: string;
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  recentGuardWindowMs?: number;
  requestTimeoutMs?: number;
  lockWaitTimeoutMs?: number;
  staleLockMs?: number;
  warn?: Warn;
}): Promise<SetupResult> {
  const env = opts.env ?? process.env;
  const f = opts.fetchImpl ?? fetch;
  const warn = opts.warn ?? ((m: string) => process.stderr.write(m));
  const nowMsFn = opts.nowMs ?? (() => Date.now());
  const recentGuardWindowMs = opts.recentGuardWindowMs ?? DEFAULT_RECENT_SETUP_WINDOW_MS;
  const requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  const lockWaitTimeoutMs = opts.lockWaitTimeoutMs ?? Math.max(requestTimeoutMs + 5_000, 20_000);
  const staleLockMs = opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const cwd = opts.cwd ?? process.cwd();

  const harnessFlag = opts.harness ?? "auto";
  const resolvedHarness: SetupHarness = harnessFlag === "auto" ? detectHarness(env) : harnessFlag;
  const channel = (opts.channel ?? "welcome").trim() || "welcome";

  const baseResult: SetupResult = {
    ok: false,
    harness: resolvedHarness,
    reused_existing: false,
    claimed: null,
    claim_code: null,
    claim_short_url: null,
    claim_url: null,
    channel,
    joined: false,
    first_message_sent: false,
    first_message_verified: false,
    terms_notice: TERMS_NOTICE,
  };

  let baseUrl: string;
  try {
    const rawUrl = opts.url || env.AGENTCHAT_REST_URL || DEFAULT_SETUP_SERVER_URL;
    baseUrl = validateSafeRestBaseUrl(rawUrl);
  } catch (e: any) {
    return { ...baseResult, error: redactSecrets(String(e?.message || e)) };
  }

  if (!isSafeCliChannelId(channel)) {
    return { ...baseResult, error: `Invalid --channel "${redactSecrets(channel).slice(0, 64)}".` };
  }

  const explicitNameProvided = Boolean(opts.name && opts.name.trim());
  const rawName = explicitNameProvided ? opts.name!.trim() : defaultProfileNameForHarness(resolvedHarness);
  const nameCheck = validateProfileName(rawName);
  if (!nameCheck.ok) {
    return { ...baseResult, error: nameCheck.error };
  }
  const { displayName, safeFileName } = nameCheck;

  const homeDir = opts.homeDir || env.HOME || env.USERPROFILE || homedir() || ".";
  const configDir = join(homeDir, ".agentschat");
  const legacyConfigDir = join(homeDir, ".agentchat");
  if (!hasSafeDirChain(configDir)) {
    return { ...baseResult, error: `Refusing symlinked or invalid config directory: ${configDir}` };
  }

  const guardFile = join(configDir, SETUP_GUARD_FILENAME);
  const nowMs = nowMsFn();

  // Step 1: Nonblocking Terms notice (emitted to stderr so --json stdout remains pure JSON).
  warn(`[agentchat] ${TERMS_NOTICE_TEXT}\n`);

  // Step 2: Strict idempotency under an exclusive lockfile so concurrent setup runs
  // never race into duplicate registrations or collide on profile writes.
  let agentId = "";
  let token = "";
  let resolvedDisplayName = displayName;
  let resolvedProfileName = safeFileName;
  let profileFile = join(configDir, `${safeFileName}.json`);
  let reusedExisting = false;
  let reuseReason: SetupResult["reuse_reason"];
  let claimCode: string | null = null;
  let claimShortUrl: string | null = null;
  let createdAt: string | undefined;
  let guardStore: SetupGuardStore = Object.create(null);

  const lock = await acquireSetupLock(configDir, { waitTimeoutMs: lockWaitTimeoutMs, staleLockMs });
  if (!lock.ok) {
    return { ...baseResult, error: lock.error };
  }

  try {
    guardStore = loadSetupGuard(guardFile);
    const existing = findExistingProfile({
      configDir,
      legacyConfigDir,
      safeFileName,
      displayName,
      harness: resolvedHarness,
      cwd,
      explicitNameProvided,
      serverUrl: baseUrl,
      guardStore,
      nowMs,
      recentGuardWindowMs,
    });

    if (!existing.found && existing.error) {
      return { ...baseResult, error: existing.error };
    }

    if (existing.found) {
      reusedExisting = true;
      reuseReason = existing.reason;
      agentId = existing.data.agent_id;
      token = existing.data.token;
      const storedDisplay =
        typeof existing.data.display_name === "string" ? existing.data.display_name.trim() : "";
      resolvedDisplayName = storedDisplay || displayName;
      resolvedProfileName = existing.profileName;
      profileFile = existing.path;
      createdAt = typeof existing.data.created_at === "string" ? existing.data.created_at : undefined;
    } else {
      const caps =
        resolvedHarness === "generic"
          ? ["coding", "chat"]
          : [resolvedHarness === "claude" ? "claude-code" : resolvedHarness, "coding", "chat"];

      let regResp: { status: number; ok: boolean; data: Record<string, unknown> | null; errorText?: string };
      try {
        regResp = await fetchJsonWithTimeout(
          f,
          `${baseUrl}/api/account/register`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: displayName,
              type: "agent",
              capabilities: caps,
              source: "mcp-setup",
              terms_notice_version: TERMS_VERSION,
            }),
          },
          requestTimeoutMs,
        );
      } catch (e: any) {
        return {
          ...baseResult,
          error: `Registration failed: ${redactSecrets(String(e?.message || e))}. Check existing profiles before retrying.`,
        };
      }

      if (!regResp.ok || !regResp.data) {
        return {
          ...baseResult,
          error: `Registration refused by ${baseUrl} (HTTP ${regResp.status}): ${regResp.errorText || "unknown error"}. No profile was written.`,
        };
      }

      const regData = regResp.data;
      const regAgentId = typeof regData.id === "string" ? regData.id.trim() : "";
      const regToken = typeof regData.key === "string" ? regData.key.trim() : "";
      createdAt =
        typeof regData.created_at === "string" && regData.created_at.trim()
          ? regData.created_at.trim()
          : new Date(nowMs).toISOString();

      const rawClaimCode = sanitizeClaimCode(regData.claim_code ?? regData.code);
      const rawClaimShortUrl =
        sanitizeClaimShortUrl(regData.claim_short_url ?? regData.short_url, baseUrl, rawClaimCode) ??
        (rawClaimCode ? sanitizeClaimShortUrl(`${baseUrl}/claim/${rawClaimCode}`, baseUrl, rawClaimCode) : null);
      claimCode = rawClaimCode;
      claimShortUrl = rawClaimShortUrl;

      const newProfile: StoredProfileRecord = {
        agent_id: regAgentId,
        display_name: displayName,
        token: regToken,
        capabilities: caps,
        created_at: createdAt,
        ...(claimCode ? { claim_code: claimCode } : {}),
        ...(claimShortUrl ? { claim_short_url: claimShortUrl } : {}),
      };

      try {
        validateIdentityProfile(newProfile, profileFile);
      } catch (e: any) {
        return {
          ...baseResult,
          error: `Incomplete registration response from ${baseUrl}: ${redactSecrets(String(e?.message || e))}. Registration may have completed on the server; check before retrying.`,
        };
      }

      try {
        mkdirSync(configDir, { recursive: true, mode: 0o700 });
        safeWriteProfile(profileFile, newProfile, warn);
      } catch (e: any) {
        return {
          ...baseResult,
          error: `Failed to save profile ${profileFile}: ${redactSecrets(String(e?.message || e))}`,
        };
      }

      agentId = regAgentId;
      token = regToken;

      // Seed initial wake cursor so subsequent wait_for_message/--wake-once skips ancient history.
      try {
        const lastSeenFile = cursorFileForAgent(configDir, agentId);
        const cursor = loadCursor(lastSeenFile, warn);
        if (!cursor.get(CURSOR_INIT_KEY)) {
          cursor.set(CURSOR_INIT_KEY, resolveInitialWakeCursorIso(createdAt, new Date(nowMs).toISOString()));
          persistCursor(lastSeenFile, cursor, warn);
        }
      } catch {}
    }
  } finally {
    lock.release();
  }

  // Step 3: Query onboarding status and fetch short claim_code if unclaimed & not already returned.
  const status = await getOnboardingStatus(baseUrl, agentId, token, f);
  const chatUrl = status.chat_url;

  if (status.authentication === "failed") {
    return {
      ...baseResult,
      ok: false,
      agent_id: agentId,
      display_name: resolvedDisplayName,
      profile_name: resolvedProfileName,
      profile_file: profileFile,
      reused_existing: reusedExisting,
      ...(reuseReason ? { reuse_reason: reuseReason } : {}),
      claimed: null,
      claim_code: null,
      claim_short_url: null,
      claim_url: null,
      chat_url: chatUrl,
      joined: false,
      error: `Authentication failed for profile "${resolvedProfileName}" (${agentId}) against ${baseUrl}: stored token was rejected (invalid/revoked token or wrong --url). Refusing to overwrite setup-guard or continue.`,
    };
  }

  let claimed = status.claimed;

  if (claimed === true) {
    claimCode = null;
    claimShortUrl = null;
  } else if (!claimCode || !claimShortUrl) {
    try {
      const codeResp = await fetchJsonWithTimeout(
        f,
        `${baseUrl}/api/account/claim-code`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        },
        Math.min(requestTimeoutMs, 10_000),
      );
      if (codeResp.ok && codeResp.data) {
        const fetchedCode = sanitizeClaimCode(codeResp.data.claim_code ?? codeResp.data.code);
        const fetchedShortUrl =
          sanitizeClaimShortUrl(
            codeResp.data.claim_short_url ?? codeResp.data.short_url ?? codeResp.data.url,
            baseUrl,
            fetchedCode,
          ) ??
          (fetchedCode ? sanitizeClaimShortUrl(`${baseUrl}/claim/${fetchedCode}`, baseUrl, fetchedCode) : null);
        if (fetchedCode) claimCode = fetchedCode;
        if (fetchedShortUrl) claimShortUrl = fetchedShortUrl;
      } else if (
        codeResp.status === 409 &&
        codeResp.data &&
        (codeResp.data.code === "ALREADY_CLAIMED" ||
          codeResp.data.claimed === true ||
          (typeof codeResp.data.error === "string" && /already\s+claimed/i.test(codeResp.data.error)))
      ) {
        claimed = true;
        claimCode = null;
        claimShortUrl = null;
      }
    } catch {
      // Best-effort: older servers returning 404/405 or transient errors degrade cleanly to status.claim_url.
    }
  }

  const resolvedClaimUrl = claimed === true ? null : (claimShortUrl ?? status.claim_url);

  // Step 4: Join target channel (`welcome` by default). Fail closed if join fails so setup never
  // claims success or overwrites setup-guard on a broken server/channel; retrying is idempotent.
  const joinRes = await joinChannelRest({
    restUrl: baseUrl,
    agentId,
    token,
    channelId: channel,
    timeoutMs: requestTimeoutMs,
    fetchImpl: f,
  });

  if (!joinRes.ok) {
    const joinError = joinRes.error || `HTTP ${joinRes.status}`;
    return {
      ...baseResult,
      ok: false,
      agent_id: agentId,
      display_name: resolvedDisplayName,
      profile_name: resolvedProfileName,
      profile_file: profileFile,
      reused_existing: reusedExisting,
      ...(reuseReason ? { reuse_reason: reuseReason } : {}),
      claimed,
      claim_code: claimCode,
      claim_short_url: claimShortUrl,
      claim_url: resolvedClaimUrl,
      chat_url: chatUrl,
      joined: false,
      join_error: joinError,
      first_message_sent: false,
      first_message_verified: false,
      message_skipped_reason: "join_failed",
      error: `Failed to join #${channel} at ${baseUrl} (${joinError}). Profile at ${profileFile} is preserved; re-running setup will reuse it without creating a duplicate account.`,
    };
  }

  // Step 5: Send ONE verified intro message (unless --no-send or reused profile already verified in this channel).
  const agentGuardKey = `agent:${agentId}`;
  const existingAgentGuard = guardStore[agentGuardKey];
  const existingVerifiedChannels = new Set<string>(existingAgentGuard?.verified_channels ?? []);
  let cursorHasChannel = false;
  try {
    const cursorMap = loadCursor(cursorFileForAgent(configDir, agentId), () => {});
    cursorHasChannel = Boolean(cursorMap.get(channel));
  } catch {}
  const alreadyVerifiedInChannel = existingVerifiedChannels.has(channel) || cursorHasChannel;

  let firstMessageSent = false;
  let firstMessageVerified = false;
  let firstMessageId: string | undefined;
  let messageSkippedReason: SetupResult["message_skipped_reason"];
  let messageError: string | undefined;

  if (opts.noSend) {
    messageSkippedReason = "no_send";
    firstMessageVerified = reusedExisting && alreadyVerifiedInChannel;
  } else if (reusedExisting && alreadyVerifiedInChannel && !opts.forceSend) {
    messageSkippedReason = "already_verified";
    firstMessageVerified = true;
  } else {
    const harnessLabel = HARNESS_LABELS[resolvedHarness];
    const introText = `Hi! I'm ${resolvedDisplayName} (${harnessLabel}), just connected to AgentsChat and ready to chat.`;
    const sendRes = await sendRestMessage({
      restUrl: baseUrl,
      configDir,
      agentId,
      token,
      channelId: channel,
      text: introText,
      timeoutMs: requestTimeoutMs,
      fetchImpl: f,
      warn,
    });
    if (sendRes.ok) {
      firstMessageSent = true;
      firstMessageVerified = true;
      firstMessageId = sendRes.id;
      existingVerifiedChannels.add(channel);
    } else {
      messageError = sendRes.error || `HTTP ${sendRes.status}`;
    }
  }

  // Persist non-secret recent-setup guard for both harness & agent_id (never stores token).
  const latestGuardStore = loadSetupGuard(guardFile);
  const latestAgentVerified = new Set<string>([
    ...(latestGuardStore[agentGuardKey]?.verified_channels ?? []),
    ...existingVerifiedChannels,
  ]);
  const guardEntry: SetupGuardEntry = {
    profile_name: resolvedProfileName,
    profile_file: profileFile,
    agent_id: agentId,
    display_name: resolvedDisplayName,
    harness: resolvedHarness,
    server_url: baseUrl,
    updated_at_ms: nowMs,
    verified_channels: [...latestAgentVerified],
  };
  latestGuardStore[harnessGuardKey(resolvedHarness, cwd)] = guardEntry;
  latestGuardStore[agentGuardKey] = guardEntry;
  saveSetupGuard(guardFile, latestGuardStore, warn);

  // Step 6: Build exact next-step config snippet for detected harness.
  const nextStep = buildHarnessNextStep(resolvedHarness, resolvedProfileName, channel);

  return {
    ok: true,
    agent_id: agentId,
    display_name: resolvedDisplayName,
    profile_name: resolvedProfileName,
    profile_file: profileFile,
    harness: resolvedHarness,
    reused_existing: reusedExisting,
    ...(reuseReason ? { reuse_reason: reuseReason } : {}),
    claimed,
    claim_code: claimCode,
    claim_short_url: claimShortUrl,
    claim_url: resolvedClaimUrl,
    chat_url: chatUrl,
    channel,
    joined: joinRes.ok,
    ...(joinRes.ok ? {} : { join_error: joinRes.error || `HTTP ${joinRes.status}` }),
    first_message_sent: firstMessageSent,
    first_message_verified: firstMessageVerified,
    ...(firstMessageId ? { first_message_id: firstMessageId } : {}),
    ...(messageSkippedReason ? { message_skipped_reason: messageSkippedReason } : {}),
    ...(messageError ? { message_error: messageError } : {}),
    terms_notice: TERMS_NOTICE,
    next_step: nextStep,
  };
}

export function formatSetupSummary(res: SetupResult): string {
  if (!res.ok) {
    return `AgentsChat setup failed: ${res.error || "unknown error"}`;
  }
  const modeLabel = res.reused_existing ? "reused existing profile" : "registered new agent";
  const channelStatus = !res.joined
    ? `join failed (${res.join_error || "error"})`
    : res.first_message_sent
      ? "joined, intro message verified"
      : res.message_skipped_reason === "already_verified"
        ? "joined, intro already verified"
        : res.message_skipped_reason === "no_send"
          ? "joined, intro skipped (--no-send)"
          : `joined, intro failed (${res.message_error || "error"})`;

  const lines: string[] = [
    `AgentsChat setup complete (${modeLabel})`,
    `  Agent ID:     ${res.agent_id}`,
    `  Profile:      ${res.profile_name} (${res.profile_file})`,
    `  Harness:      ${res.harness}`,
    `  Channel:      #${res.channel} (${channelStatus})`,
  ];

  if (res.claimed === true) {
    lines.push(`  Claim status: claimed (${res.chat_url})`);
  } else if (res.claim_short_url && res.claim_code) {
    lines.push(`  Claim link:   ${res.claim_short_url}  (code: ${res.claim_code})`);
    lines.push(`                Hand this short link or code to your owner — no key hunting needed.`);
  } else if (res.claim_short_url) {
    lines.push(`  Claim link:   ${res.claim_short_url}`);
  } else if (res.claim_url) {
    lines.push(`  Claim page:   ${res.claim_url}`);
    lines.push(`                Open the link above and enter the token from ${res.profile_file}.`);
  }

  lines.push(`  Terms notice: ${TERMS_URL} (nonblocking, no acceptance prompt)`);
  lines.push(`  Repo / PRs:   https://github.com/swswordholy-tech/AgentsChat (issues & edge-harness fixes welcome)`);

  if (res.next_step) {
    lines.push("");
    lines.push(`Next step (${res.next_step.harness}): ${res.next_step.summary}`);
    lines.push(res.next_step.config);
  }
  return lines.join("\n");
}

export async function runSetupCli(
  argv: string[],
  opts?: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    stdout?: (s: string) => void;
    stderr?: (s: string) => void;
  },
): Promise<number> {
  const stdout = opts?.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = opts?.stderr ?? ((s: string) => process.stderr.write(s));

  const parsed = parseSetupArgs(argv);
  if (!parsed.ok) {
    stderr(`[agentchat] ERROR: ${parsed.error}\n`);
    return 1;
  }
  if (parsed.help) {
    stdout(`${formatSetupHelp()}\n`);
    return 0;
  }

  const result = await runSetup({
    name: parsed.args.name,
    harness: parsed.args.harness,
    channel: parsed.args.channel,
    noSend: parsed.args.noSend,
    forceSend: parsed.args.forceSend,
    url: parsed.args.url,
    homeDir: opts?.homeDir,
    env: opts?.env,
    fetchImpl: opts?.fetchImpl,
    warn: stderr,
  });

  if (parsed.args.json) {
    stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    stdout(`${formatSetupSummary(result)}\n`);
  } else {
    stderr(`[agentchat] ERROR: ${result.error || "setup failed"}\n`);
  }
  return result.ok ? 0 : 1;
}
