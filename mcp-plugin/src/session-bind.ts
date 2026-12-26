/**
 * Unified session binding & single-active-instance lock across harnesses
 * (Claude Code, Antigravity / agy, ZCode, Codex foreground & app-server bridge).
 *
 * 1. Session binding (`~/.agentschat/session-binds.json`):
 *    Maps a harness session/conversation ID (`CLAUDE_CODE_SESSION_ID`,
 *    `ANTIGRAVITY_CONVERSATION_ID`, `ZCODE_SESSION_ID`, or MCP `_meta.session_id`)
 *    to an AgentsChat profile name so each window remembers its bound identity
 *    across restarts without hardcoding `--profile` in global MCP config.
 *
 * 2. Single-active-instance lock (`<lockDir>/<agent_id>.lock`):
 *    Ensures at most ONE live process (foreground window or background bridge)
 *    uses a given `agent_id` at the same time. Checks `process.kill(pid, 0)` so
 *    crashed/closed processes automatically release their lock (never deadlocks).
 */
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { safeWriteProfile } from "./profile-store.ts";
import { extractGeminiDesktopSessionFromWorkspaceDir, isGeminiDesktopHostProcess } from "./gemini-desktop.ts";
import {
  captureProcessIdentitySnapshot,
  generateLockNonce,
  inspectLockHolderLiveness,
  readLockSnapshot,
  unlinkIfSameLockSnapshot,
  writeLockFileAtomically,
  type ProcessInspectionDeps,
} from "./lock-ownership.ts";

export { extractGeminiDesktopSessionFromWorkspaceDir, isGeminiDesktopHostProcess };
export const DEFAULT_SESSION_BINDS_FILENAME = "session-binds.json";
export const LEGACY_AGY_BINDS_FILENAME = "agy-binds.json";
export const HOOK_SESSIONS_FILENAME = "hook-sessions.json";

export type HarnessRuntime =
  | "claude-code"
  | "antigravity"
  | "zcode"
  | "codebuddy"
  | "qoder"
  | "qoder-cn"
  | "trae"
  | "dsh"
  | "gemini-desktop"
  | "codex-bridge"
  | "custom"
  | "mcp";

export interface DetectedSession {
  sessionId: string;
  runtime: HarnessRuntime;
  workspacePath?: string;
}

export interface AgentLockRecord {
  pid: number;
  agentId: string;
  profileName?: string | null;
  sessionId?: string | null;
  runtime?: HarnessRuntime | string;
  updatedAt: string;
  lockNonce?: string;
  startedAtMs?: number | null;
  linuxStartTicks?: string | null;
  bootId?: string | null;
  processHint?: string | null;
}

export interface AgentLockCheck {
  locked: boolean;
  holder?: AgentLockRecord;
  stale?: boolean;
}

/** Check whether a local OS process is still alive. Never throws. */
export function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    if (e && typeof e === "object" && e.code === "EPERM") return true;
    return false;
  }
}

/** Deterministic per-HOME lock directory in tmpdir (cleared on OS reboot, isolated in tests). */
export function resolveLockDir(homeDir: string, env: Record<string, string | undefined> = process.env): string {
  const explicit = env.AGENTSCHAT_LOCK_DIR?.trim();
  if (
    explicit &&
    explicit.length <= 4096 &&
    !explicit.startsWith("-") &&
    !CONTROL_CHAR_RE.test(explicit) &&
    isAbsolute(explicit) &&
    isSafeDirOrMissing(explicit)
  ) {
    return explicit;
  }
  const hash = createHash("sha256").update(homeDir || ".").digest("hex").slice(0, 12);
  const baseTmp = process.platform === "win32" ? tmpdir() : "/tmp";
  return join(baseTmp, `agentschat-locks-${hash}`);
}

const LOCK_FILE_MAX_BYTES = 64 * 1024;
const LOCK_KEY_MAX_CHARS = 128;
const SESSION_BINDS_MAX_BYTES = 1024 * 1024;
const MAX_SESSION_BINDS_ENTRIES = 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const WINDOWS_DEVICE_STEM_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const UNSAFE_BIND_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);
// NOTE: "profile" MUST NEVER be added here — `profile.json` is the default boot identity slot.
const RESERVED_BIND_SIDECARS = new Set([
  "session-binds",
  "session-binds.meta",
  "session-binds_meta",
  "agy-binds",
  "agy-binds.meta",
  "agy-binds_meta",
  "grok-binds",
  "grok-binds.meta",
  "grok-binds_meta",
  "agy-session-binds",
  "identity-guard",
  "cursor",
  "read-cursors",
  "mention-timestamps",
  "wake-pids",
  "config",
  "codex-bots",
  "dsh",
  "muse",
]);

function safeLstat(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function readBoundedRegularJson(path: string, maxBytes: number): unknown | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isSafeTargetFileOrMissing(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile();
  } catch (e: any) {
    return Boolean(e && typeof e === "object" && e.code === "ENOENT");
  }
}

function isAllowedDarwinSystemLink(dirPath: string): boolean {
  if (process.platform !== "darwin") return false;
  if (dirPath !== "/var" && dirPath !== "/tmp" && dirPath !== "/etc") return false;
  try {
    const expected = `/private${dirPath}`;
    return (
      readlinkSync(dirPath) === `private${dirPath}` &&
      realpathSync(dirPath) === expected &&
      !lstatSync("/private").isSymbolicLink() &&
      lstatSync("/private").isDirectory() &&
      !lstatSync(expected).isSymbolicLink() &&
      statSync(expected).isDirectory()
    );
  } catch {
    return false;
  }
}

function hasSafeRawDotDotSegments(rawPath: string): boolean {
  if (!rawPath.includes("..")) return true;
  const baseAbs = isAbsolute(rawPath) ? rawPath : `${process.cwd()}/${rawPath}`;
  const root = parse(baseAbs).root;
  const rawParts = baseAbs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const part of rawParts) {
    if (part === ".") continue;
    if (part === "..") {
      cur = resolve(cur, "..");
      continue;
    }
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        if (isAllowedDarwinSystemLink(cur)) continue;
        return false;
      }
      if (!st.isDirectory()) return false;
    } catch (e: any) {
      if (e && typeof e === "object" && e.code === "ENOENT") continue;
      return false;
    }
  }
  return true;
}

function isSafeDirOrMissing(dirPath: string): boolean {
  if (!dirPath || CONTROL_CHAR_RE.test(dirPath)) return false;
  if (!hasSafeRawDotDotSegments(dirPath)) return false;
  const abs = resolve(dirPath);
  const root = parse(abs).root;
  const segments = abs.slice(root.length).split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        if (isAllowedDarwinSystemLink(cur)) continue;
        return false;
      }
      if (!st.isDirectory()) return false;
    } catch (e: any) {
      if (e && typeof e === "object" && e.code === "ENOENT") return true;
      return false;
    }
  }
  return true;
}

function isValidBindToken(value: string): boolean {
  return value.length > 0 && value.length <= 256 && !CONTROL_CHAR_RE.test(value);
}

export function isReservedProfileSidecarName(profileName: string): boolean {
  if (typeof profileName !== "string") return false;
  const trimmed = profileName.trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\")) return false;
  const rawStem = trimmed.replace(/\.json$/i, "");
  const stem = rawStem.toLowerCase();
  const normalizedStem = stem.replace(/[^a-z0-9_-]/g, "_");
  return Boolean(stem) && (RESERVED_BIND_SIDECARS.has(stem) || RESERVED_BIND_SIDECARS.has(normalizedStem));
}

function isValidBoundProfileName(value: string): boolean {
  if (
    !isValidBindToken(value) ||
    value === "." ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\")
  ) {
    return false;
  }
  const rawStem = value.replace(/\.json$/i, "");
  const stem = rawStem.toLowerCase();
  const normalizedStem = stem.replace(/[^a-z0-9_-]/g, "_");
  return (
    Boolean(stem) &&
    !WINDOWS_DEVICE_STEM_RE.test(rawStem) &&
    !isUnsafeBindKey(value) &&
    !isUnsafeBindKey(stem) &&
    !RESERVED_BIND_SIDECARS.has(stem) &&
    !RESERVED_BIND_SIDECARS.has(normalizedStem)
  );
}

export function lockFilePath(lockDir: string, agentId: string): string {
  const trimmed = String(agentId || "").trim();
  let safe = trimmed.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (safe.length > LOCK_KEY_MAX_CHARS) {
    const digest = createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
    safe = `${safe.slice(0, LOCK_KEY_MAX_CHARS - 13)}_${digest}`;
  }
  if (!safe || isUnsafeBindKey(safe)) {
    safe = `_${safe}`;
  }
  return join(lockDir, `${safe}.lock`);
}

export function readAgentLock(lockDir: string, agentId: string): AgentLockRecord | null {
  if (!agentId || !isSafeDirOrMissing(lockDir)) return null;
  const file = lockFilePath(lockDir, agentId);
  const snapshot = readLockSnapshot<AgentLockRecord>(file, LOCK_FILE_MAX_BYTES);
  return snapshot.kind === "ok" ? snapshot.record : null;
}

function evaluateActiveLockHolder(
  record: AgentLockRecord,
  currentPid: number,
  opts: { currentSessionId?: string | null; lockOwnerPid?: number | null },
): AgentLockCheck {
  if (record.pid === currentPid) {
    if (opts.currentSessionId && record.sessionId && opts.currentSessionId !== record.sessionId) {
      return { locked: true, holder: record };
    }
    return { locked: false, holder: record };
  }
  if (opts.lockOwnerPid && record.pid === opts.lockOwnerPid) return { locked: false, holder: record };
  if (opts.currentSessionId && record.sessionId && opts.currentSessionId === record.sessionId) {
    return { locked: false, holder: record };
  }
  return { locked: true, holder: record };
}

/**
 * Check if `agentId` is currently locked by ANOTHER live process.
 * Returns `{ locked: false }` if unlocked, if the lock holder PID exited
 * (or was recycled by the OS to a different process incarnation),
 * if held by `currentPid`, if held by `lockOwnerPid` (parent bridge/wake turn),
 * or if held by the same `currentSessionId`.
 */
export function checkAgentLock(opts: {
  lockDir: string;
  agentId: string;
  currentPid?: number;
  currentSessionId?: string | null;
  lockOwnerPid?: number | null;
  deps?: {
    inspection?: ProcessInspectionDeps;
    beforeStaleUnlink?: () => void;
  };
}): AgentLockCheck {
  const { lockDir, agentId } = opts;
  const currentPid = opts.currentPid ?? process.pid;
  if (!agentId || !isSafeDirOrMissing(lockDir)) return { locked: false };
  const file = lockFilePath(lockDir, agentId);
  const snapshot = readLockSnapshot<AgentLockRecord>(file, LOCK_FILE_MAX_BYTES);
  if (snapshot.kind === "missing" || snapshot.kind === "symlink") {
    return { locked: false };
  }
  if (snapshot.kind === "corrupt") {
    const ageMs = Date.now() - snapshot.stat.mtimeMs;
    if (ageMs > 1_000 || ageMs < -1_000) {
      opts.deps?.beforeStaleUnlink?.();
      const unlinked = unlinkIfSameLockSnapshot(file, snapshot, LOCK_FILE_MAX_BYTES);
      if (!unlinked) {
        const latest = readLockSnapshot<AgentLockRecord>(file, LOCK_FILE_MAX_BYTES);
        if (latest.kind === "ok") {
          const latestLiveness = inspectLockHolderLiveness(latest.record, opts.deps?.inspection);
          if (latestLiveness === "exited") {
            return { locked: false, stale: true };
          }
          return evaluateActiveLockHolder(latest.record, currentPid, opts);
        }
      }
    }
    return { locked: false };
  }

  const record = snapshot.record;
  const liveness = inspectLockHolderLiveness(record, opts.deps?.inspection);
  if (liveness === "exited") {
    opts.deps?.beforeStaleUnlink?.();
    const unlinked = unlinkIfSameLockSnapshot(file, snapshot, LOCK_FILE_MAX_BYTES);
    if (unlinked) {
      return { locked: false, stale: true };
    }
    // Another actor modified or replaced the lock file between read and unlink: re-read once.
    const latest = readLockSnapshot<AgentLockRecord>(file, LOCK_FILE_MAX_BYTES);
    if (latest.kind === "missing") {
      return { locked: false, stale: true };
    }
    if (latest.kind !== "ok") {
      return { locked: false };
    }
    const latestLiveness = inspectLockHolderLiveness(latest.record, opts.deps?.inspection);
    if (latestLiveness === "exited") {
      return { locked: false, stale: true };
    }
    return evaluateActiveLockHolder(latest.record, currentPid, opts);
  }

  return evaluateActiveLockHolder(record, currentPid, opts);
}

/** Write/update the lock for `agentId` owned by `currentPid`. */
export function acquireAgentLock(opts: {
  lockDir: string;
  agentId: string;
  profileName?: string | null;
  sessionId?: string | null;
  runtime?: HarnessRuntime | string;
  currentPid?: number;
}): AgentLockRecord | null {
  if (!opts.agentId) return null;
  const file = lockFilePath(opts.lockDir, opts.agentId);
  if (!isSafeDirOrMissing(opts.lockDir) || !isSafeTargetFileOrMissing(file)) return null;
  const targetPid = opts.currentPid ?? process.pid;
  const lockNonce = generateLockNonce();
  const identity =
    Number.isSafeInteger(targetPid) && targetPid > 0 && isPidAlive(targetPid)
      ? captureProcessIdentitySnapshot(targetPid)
      : null;

  const record: AgentLockRecord = {
    pid: targetPid,
    agentId: opts.agentId,
    profileName: opts.profileName ?? null,
    sessionId: opts.sessionId ?? null,
    runtime: opts.runtime ?? "mcp",
    updatedAt: new Date().toISOString(),
    lockNonce,
    startedAtMs: identity?.startedAtMs ?? null,
    ...(identity?.linuxStartTicks ? { linuxStartTicks: identity.linuxStartTicks } : {}),
    ...(identity?.bootId ? { bootId: identity.bootId } : {}),
    ...(identity?.processHint ? { processHint: identity.processHint } : {}),
  };
  try {
    mkdirSync(opts.lockDir, { recursive: true, mode: 0o700 });
    writeLockFileAtomically({
      lockDir: opts.lockDir,
      file,
      lockNonce,
      data: record,
      isSafeDir: isSafeDirOrMissing,
      isSafeTarget: isSafeTargetFileOrMissing,
    });
    return record;
  } catch {
    return null;
  }
}

/** Release `<agentId>.lock` only if owned by `currentPid` (or `currentSessionId`, or proven dead). */
export function releaseAgentLock(opts: {
  lockDir: string;
  agentId: string;
  currentPid?: number;
  currentSessionId?: string | null;
  expectedLockNonce?: string;
  deps?: { inspection?: ProcessInspectionDeps };
}): boolean {
  if (!opts.agentId || !isSafeDirOrMissing(opts.lockDir)) return false;
  const currentPid = opts.currentPid ?? process.pid;
  const file = lockFilePath(opts.lockDir, opts.agentId);
  const snapshot = readLockSnapshot<AgentLockRecord>(file, LOCK_FILE_MAX_BYTES);
  if (snapshot.kind === "missing" || snapshot.kind === "symlink") {
    return false;
  }
  if (snapshot.kind === "corrupt") {
    const ageMs = Date.now() - snapshot.stat.mtimeMs;
    if (ageMs > 1_000 || ageMs < -1_000) {
      return unlinkIfSameLockSnapshot(file, snapshot, LOCK_FILE_MAX_BYTES);
    }
    return false;
  }

  const existing = snapshot.record;
  if (opts.expectedLockNonce && existing.lockNonce && existing.lockNonce !== opts.expectedLockNonce) {
    return false;
  }
  const samePid = existing.pid === currentPid;
  const sameSession = Boolean(opts.currentSessionId && existing.sessionId && opts.currentSessionId === existing.sessionId);
  const dead = inspectLockHolderLiveness(existing, opts.deps?.inspection) === "exited";
  if (!samePid && !sameSession && !dead) return false;
  return unlinkIfSameLockSnapshot(file, snapshot, LOCK_FILE_MAX_BYTES);
}

function isUnsafeBindKey(key: string): boolean {
  return UNSAFE_BIND_KEYS.has(key.toLowerCase());
}

/** Parse a `session-binds.json` (or `agy-binds.json`) payload into `sessionId -> profileName`. */
export function parseSessionBinds(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_SESSION_BINDS_ENTRIES) break;
    const key = k.trim();
    if (!isValidBindToken(key) || key === "." || key === ".." || isUnsafeBindKey(key)) continue;
    if (typeof v === "string") {
      const val = v.trim();
      if (isValidBoundProfileName(val)) {
        out[key] = val;
        count += 1;
      }
    } else if (v && typeof v === "object" && typeof (v as any).profile === "string") {
      const val = (v as any).profile.trim();
      if (isValidBoundProfileName(val)) {
        out[key] = val;
        count += 1;
      }
    }
  }
  return out;
}

export function loadSessionBinds(configDir: string): Record<string, string> {
  if (!isSafeDirOrMissing(configDir)) return {};
  const merged: Record<string, string> = {};
  for (const filename of [LEGACY_AGY_BINDS_FILENAME, DEFAULT_SESSION_BINDS_FILENAME]) {
    const path = join(configDir, filename);
    const parsed = readBoundedRegularJson(path, SESSION_BINDS_MAX_BYTES);
    if (parsed !== null) {
      Object.assign(merged, parseSessionBinds(parsed));
    }
  }
  return merged;
}

function resolveAgentIdForProfileName(configDir: string, name: string): string | null {
  if (!name || name === "." || name.includes("..") || name.includes("/") || name.includes("\\") || CONTROL_CHAR_RE.test(name)) return null;
  if (!isSafeDirOrMissing(configDir)) return null;
  const rawStem = name.replace(/\.json$/i, "");
  const stem = rawStem.toLowerCase();
  const base = rawStem.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (
    !base ||
    base.length > LOCK_KEY_MAX_CHARS ||
    WINDOWS_DEVICE_STEM_RE.test(rawStem) ||
    WINDOWS_DEVICE_STEM_RE.test(base) ||
    isUnsafeBindKey(base) ||
    RESERVED_BIND_SIDECARS.has(stem) ||
    RESERVED_BIND_SIDECARS.has(base.toLowerCase())
  ) {
    return null;
  }
  const profilesDir = join(configDir, "profiles");
  const candidates = isSafeDirOrMissing(profilesDir)
    ? [join(profilesDir, `${base}.json`), join(configDir, `${base}.json`)]
    : [join(configDir, `${base}.json`)];
  for (const candidate of candidates) {
    const parsed = readBoundedRegularJson(candidate, SESSION_BINDS_MAX_BYTES) as {
      agent_id?: unknown;
      agentId?: unknown;
    } | null;
    const rawId =
      typeof parsed?.agent_id === "string"
        ? parsed.agent_id
        : typeof parsed?.agentId === "string"
          ? parsed.agentId
          : "";
    if (rawId.trim()) {
      return rawId.trim();
    }
  }
  return null;
}

export function saveSessionBind(
  configDir: string,
  sessionId: string,
  profileName: string,
  opts?: { warn?: (message: string) => void },
): boolean {
  const sid = sessionId.trim();
  const prof = profileName.trim();
  if (!isValidBindToken(sid) || sid === "." || sid === ".." || isUnsafeBindKey(sid)) {
    return false;
  }
  if (!isValidBoundProfileName(prof)) {
    if (isReservedProfileSidecarName(prof)) {
      const safeProf = prof.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "?");
      const stem = safeProf.replace(/\.json$/i, "") || "my";
      const warnFn = opts?.warn ?? ((m: string) => process.stderr.write(m));
      warnFn(
        `[agentchat] WARNING: Refusing to bind session in session-binds.json to reserved sidecar profile name "${safeProf}". Rename or register under a non-reserved profile name (e.g. "${stem}-bot").\n`,
      );
    }
    return false;
  }
  if (!isSafeDirOrMissing(configDir)) return false;
  const path = join(configDir, DEFAULT_SESSION_BINDS_FILENAME);
  if (!isSafeTargetFileOrMissing(path)) return false;
  const targetAgentId = resolveAgentIdForProfileName(configDir, prof);
  const isSameProfileOrAgent = (existingProf: string): boolean => {
    if (existingProf === prof) return true;
    if (!targetAgentId) return false;
    return resolveAgentIdForProfileName(configDir, existingProf) === targetAgentId;
  };
  let current: Record<string, string> = {};
  const existingParsed = readBoundedRegularJson(path, SESSION_BINDS_MAX_BYTES);
  if (existingParsed !== null) {
    current = parseSessionBinds(existingParsed);
  }
  // Enforce 1:1 (profileName & agent_id) <-> sessionId mapping so re-binding a
  // profile (or an alias file such as `profile.json` + `<Name>.json` sharing one
  // `agent_id`) replaces any stale conversation bound to the same identity.
  for (const [existingSid, existingProf] of Object.entries(current)) {
    if (existingSid !== sid && isSameProfileOrAgent(existingProf)) {
      delete current[existingSid];
    }
  }
  delete current[sid];
  current[sid] = prof;
  mkdirSync(configDir, { recursive: true });
  safeWriteProfile(path, current);

  const legacyPath = join(configDir, LEGACY_AGY_BINDS_FILENAME);
  if (isSafeTargetFileOrMissing(legacyPath)) {
    const legacyParsed = readBoundedRegularJson(legacyPath, SESSION_BINDS_MAX_BYTES);
    if (legacyParsed !== null) {
      try {
        const legacy = parseSessionBinds(legacyParsed);
        let changed = false;
        for (const [existingSid, existingProf] of Object.entries(legacy)) {
          if (existingSid !== sid && isSameProfileOrAgent(existingProf)) {
            delete legacy[existingSid];
            changed = true;
          }
        }
        if (changed) safeWriteProfile(legacyPath, legacy);
      } catch {}
    }
  }
  return true;
}

export function removeSessionBind(configDir: string, sessionId: string): boolean {
  const sid = sessionId.trim();
  if (!isValidBindToken(sid) || sid === "." || sid === ".." || isUnsafeBindKey(sid)) return false;
  if (!isSafeDirOrMissing(configDir)) return false;
  let removed = false;
  for (const filename of [DEFAULT_SESSION_BINDS_FILENAME, LEGACY_AGY_BINDS_FILENAME]) {
    const path = join(configDir, filename);
    if (!isSafeTargetFileOrMissing(path)) continue;
    const raw = readBoundedRegularJson(path, SESSION_BINDS_MAX_BYTES);
    if (raw === null) continue;
    try {
      const current = parseSessionBinds(raw);
      if (Object.hasOwn(current, sid)) {
        delete current[sid];
        safeWriteProfile(path, current);
        removed = true;
      }
    } catch {}
  }
  return removed;
}

/** Find the sessionId bound to a given `profileName` (e.g. for Antigravity/ZCode inbound routing). */
export function findBoundSessionForProfile(
  configDir: string,
  profileName: string | null | undefined,
  filter?: (sessionId: string) => boolean,
): string | null {
  if (!profileName) return null;
  const target = profileName.trim();
  if (!target) return null;
  const binds = loadSessionBinds(configDir);
  const matches: string[] = [];
  for (const [sid, prof] of Object.entries(binds)) {
    if (prof === target && (!filter || filter(sid))) matches.push(sid);
  }
  return matches.length > 0 ? matches[matches.length - 1]! : null;
}

function isSafeDetectedSessionId(sid: string): boolean {
  return isValidBindToken(sid) && sid !== "." && !sid.includes("..") && !sid.includes("/") && !sid.includes("\\") && !isUnsafeBindKey(sid);
}

function cleanDetectedWorkspacePath(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (!s || s.length > 4096 || s.startsWith("-") || CONTROL_CHAR_RE.test(s)) return undefined;
  return s;
}

export interface AncestorProcessInfo {
  pid: number;
  command: string;
}

export interface HookSessionEntry {
  sessionId: string;
  runtime: HarnessRuntime;
  workspacePath?: string;
  hostPid?: number;
  hostCmd?: string;
  updatedAt: string;
}

const HOOK_SESSIONS_MAX_BYTES = 512 * 1024;
const HOOK_SESSIONS_MAX_ENTRIES = 100;
const HOOK_SESSIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HOOK_CREDENTIAL_PREFIX_RE = /^(?:ac_|mcp_(?:at|rt|code)_|agent_key_|whsec_|sk-|gh[pousr]_|github_pat_|Bearer\s)/i;

/** Normalize harness aliases from hooks / env vars to canonical `HarnessRuntime`. */
export function normalizeHookRuntime(raw: unknown): HarnessRuntime | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (!v) return null;
  if (v === "codebuddy" || v === "codebuddy-code" || v === "workbuddy" || v === "workbuddy-desktop") return "codebuddy";
  if (v === "qoder" || v === "qodercli" || v === "qoder-cli" || v === "qoder-ide") return "qoder";
  if (v === "qoder-cn" || v === "qoderclicn" || v === "qodercn") return "qoder-cn";
  if (v === "trae" || v === "trae-cli" || v === "trae-agent" || v === "trae-ide") return "trae";
  if (v === "zcode") return "zcode";
  if (v === "claude-code" || v === "claude") return "claude-code";
  if (v === "antigravity" || v === "agy") return "antigravity";
  if (v === "dsh" || v === "deepseek-harness") return "dsh";
  if (v === "gemini-desktop") return "gemini-desktop";
  if (v === "codex" || v === "codex-bridge") return "codex-bridge";
  if (v === "cursor" || v === "windsurf" || v === "cline" || v === "roo-code" || v === "custom") return "custom";
  if (v === "mcp" || v === "generic") return "mcp";
  return null;
}

function extractExecutableHints(commandLine: string): string[] {
  const hints: string[] = [];
  const trimmed = commandLine.trim();
  if (!trimmed) return hints;
  const quoted = trimmed.match(/^"([^"]+)"(?:\s+(.*))?$/) || trimmed.match(/^'([^']+)'(?:\s+(.*))?$/);
  const firstToken = quoted ? quoted[1]! : trimmed.split(/\s+/)[0]!;
  const rest = quoted ? (quoted[2] ?? "") : trimmed.slice(firstToken.length).trimStart();
  hints.push(firstToken);
  // If host launched via node/bun wrapper (`node /path/to/qodercli/cli.js`), include the script path token too.
  if (/(?:^|[\\/])(?:node|bun|tsx|npx)(?:\.exe)?$/i.test(firstToken) && rest) {
    const secondQuoted = rest.match(/^"([^"]+)"/) || rest.match(/^'([^']+)'/);
    const secondToken = secondQuoted ? secondQuoted[1]! : rest.split(/\s+/)[0]!;
    if (secondToken && !secondToken.startsWith("-")) hints.push(secondToken);
  }
  return hints;
}

/**
 * Infer a known host runtime from an ordered (nearest-parent-first) list of ancestor commands.
 * Inspects only executable paths/app bundles/package dirs, ignoring test runners and CWD flags.
 */
export function inferRuntimeFromAncestorCommands(
  ancestors: readonly AncestorProcessInfo[],
): { runtime: HarnessRuntime; hostPid: number; hostCmd: string } | null {
  for (let hop = 0; hop < ancestors.length; hop++) {
    const item = ancestors[hop]!;
    const cmd = (item.command ?? "").trim();
    if (!cmd) continue;
    if (hop > 0 && (/(?:^|[\\/])bun(?:\.exe)?\s+test\b/i.test(cmd) || /(?:^|[\\/])node(?:\.exe)?\s+--test\b/i.test(cmd))) {
      break;
    }
    const hints = extractExecutableHints(cmd);
    for (const token of hints) {
      const norm = token.replace(/\\/g, "/");
      const base = norm.split("/").pop()?.toLowerCase() ?? "";
      if (
        /^qoderclicn(?:\.exe|\.cmd|\.cjs|\.mjs|\.js)?$/.test(base) ||
        /\/@qoder-ai\/qoderclicn\//i.test(norm)
      ) {
        return { runtime: "qoder-cn", hostPid: item.pid, hostCmd: base || "qoderclicn" };
      }
      if (
        /^qodercli(?:\.exe|\.cmd|\.cjs|\.mjs|\.js)?$/.test(base) ||
        /\/@qoder-ai\/qodercli\//i.test(norm) ||
        /\/Qoder\.app\/Contents\//i.test(norm)
      ) {
        return { runtime: "qoder", hostPid: item.pid, hostCmd: base || "qodercli" };
      }
      if (
        /^codebuddy(?:-code)?(?:\.exe|\.cmd|\.cjs|\.mjs|\.js)?$/.test(base) ||
        /^workbuddy(?:\.exe|\.cmd)?$/.test(base) ||
        /\/@tencent-ai\/codebuddy-code\//i.test(norm) ||
        /\/WorkBuddy\.app\/Contents\//i.test(norm)
      ) {
        return { runtime: "codebuddy", hostPid: item.pid, hostCmd: base || "codebuddy" };
      }
      if (
        /^trae(?:-cli|-agent)?(?:\.exe|\.cmd)?$/.test(base) ||
        /\/Trae\.app\/Contents\//i.test(norm)
      ) {
        return { runtime: "trae", hostPid: item.pid, hostCmd: base || "trae" };
      }
      if (
        /^zcode(?:\.exe|\.cmd|\.cjs|\.mjs|\.js)?$/.test(base) ||
        /\/ZCode\.app\/Contents\//i.test(norm)
      ) {
        return { runtime: "zcode", hostPid: item.pid, hostCmd: base || "zcode" };
      }
    }
  }
  return null;
}

/** Read up to `maxHops` ancestor processes (`pid`, `command`) nearest-parent-first. */
export function readAncestorProcesses(startPid = process.ppid, maxHops = 5): AncestorProcessInfo[] {
  const out: AncestorProcessInfo[] = [];
  if (process.platform === "win32" || !Number.isInteger(startPid) || startPid <= 1) {
    return out;
  }
  let pid = startPid;
  try {
    for (let hop = 0; hop < maxHops && pid > 1; hop++) {
      const ps = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "ppid=,command="], {
        encoding: "utf8",
        timeout: 1000,
      });
      if (ps.status !== 0 || !ps.stdout) break;
      const line = ps.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
      const m = line.match(/^(\d+)\s+(.*)$/);
      if (!m) break;
      const ppid = Number(m[1]);
      const command = m[2]!.trim();
      out.push({ pid, command });
      if (!Number.isInteger(ppid) || ppid <= 1 || ppid === pid) break;
      pid = ppid;
    }
  } catch {}
  return out;
}

export function loadHookSessions(
  configDir: string,
  nowMs = Date.now(),
): Record<string, HookSessionEntry> {
  if (!configDir || !isSafeDirOrMissing(configDir)) return {};
  const file = join(configDir, HOOK_SESSIONS_FILENAME);
  if (!isSafeTargetFileOrMissing(file)) return {};
  const raw = readBoundedRegularJson(file, HOOK_SESSIONS_MAX_BYTES);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, HookSessionEntry> = {};
  const entries = Object.entries(raw as Record<string, any>)
    .filter(([sid, rec]) => {
      if (!isSafeDetectedSessionId(sid) || !rec || typeof rec !== "object" || Array.isArray(rec)) return false;
      const updatedMs = Date.parse(String(rec.updatedAt || ""));
      if (!Number.isFinite(updatedMs) || nowMs - updatedMs > HOOK_SESSIONS_TTL_MS) return false;
      return Boolean(normalizeHookRuntime(rec.runtime));
    })
    .sort((a, b) => Date.parse(String(b[1].updatedAt || "")) - Date.parse(String(a[1].updatedAt || "")))
    .slice(0, HOOK_SESSIONS_MAX_ENTRIES);

  for (const [sid, rec] of entries) {
    const runtime = normalizeHookRuntime(rec.runtime)!;
    const workspacePath = cleanDetectedWorkspacePath(rec.workspacePath);
    const hostPid = Number.isSafeInteger(rec.hostPid) && rec.hostPid > 1 ? Number(rec.hostPid) : undefined;
    const hostCmd =
      typeof rec.hostCmd === "string" && rec.hostCmd.trim() && !CONTROL_CHAR_RE.test(rec.hostCmd)
        ? rec.hostCmd.trim().slice(0, 64)
        : undefined;
    out[sid] = {
      sessionId: sid,
      runtime,
      ...(workspacePath ? { workspacePath } : {}),
      ...(hostPid ? { hostPid } : {}),
      ...(hostCmd ? { hostCmd } : {}),
      updatedAt: String(rec.updatedAt),
    };
  }
  return out;
}

export function saveHookSession(configDir: string, entry: HookSessionEntry): boolean {
  const sid = (entry.sessionId ?? "").trim();
  const runtime = normalizeHookRuntime(entry.runtime);
  if (!configDir || !sid || !runtime || !isSafeDetectedSessionId(sid) || HOOK_CREDENTIAL_PREFIX_RE.test(sid)) {
    return false;
  }
  if (!isSafeDirOrMissing(configDir)) return false;
  const file = join(configDir, HOOK_SESSIONS_FILENAME);
  if (!isSafeTargetFileOrMissing(file)) return false;
  const nowMs = Date.now();
  const current = loadHookSessions(configDir, nowMs);
  const workspacePath = cleanDetectedWorkspacePath(entry.workspacePath);
  current[sid] = {
    sessionId: sid,
    runtime,
    ...(workspacePath ? { workspacePath } : {}),
    ...(entry.hostPid && Number.isSafeInteger(entry.hostPid) && entry.hostPid > 1 ? { hostPid: entry.hostPid } : {}),
    ...(entry.hostCmd && !CONTROL_CHAR_RE.test(entry.hostCmd) ? { hostCmd: entry.hostCmd.trim().slice(0, 64) } : {}),
    updatedAt: entry.updatedAt || new Date(nowMs).toISOString(),
  };
  const capped = Object.fromEntries(
    Object.entries(current)
      .sort((a, b) => Date.parse(b[1].updatedAt) - Date.parse(a[1].updatedAt))
      .slice(0, HOOK_SESSIONS_MAX_ENTRIES),
  );
  try {
    safeWriteProfile(file, capped);
    return true;
  } catch {
    return false;
  }
}

export function getHookSessionById(configDir: string, sessionId: string): HookSessionEntry | null {
  const sid = sessionId.trim();
  if (!sid || !isSafeDetectedSessionId(sid)) return null;
  const all = loadHookSessions(configDir);
  return Object.hasOwn(all, sid) ? all[sid]! : null;
}

export function parseHookSessionPayload(
  rawText: string,
): { sessionId: string; workspacePath?: string; runtime?: HarnessRuntime | null } | null {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  if (!trimmed || Buffer.byteLength(trimmed, "utf8") > 64 * 1024) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
    return null;
  }
  const sid = String(parsed.session_id ?? parsed.sessionId ?? "").trim();
  if (!sid || !isSafeDetectedSessionId(sid) || HOOK_CREDENTIAL_PREFIX_RE.test(sid)) {
    return null;
  }
  const rawRoot = Array.isArray(parsed.workspace_roots) ? parsed.workspace_roots[0] : undefined;
  const workspacePath =
    cleanDetectedWorkspacePath(parsed.cwd) ||
    cleanDetectedWorkspacePath(parsed.workspace_path) ||
    cleanDetectedWorkspacePath(parsed.workspacePath) ||
    cleanDetectedWorkspacePath(rawRoot);
  const runtime = normalizeHookRuntime(parsed.runtime ?? parsed.client ?? parsed.host);
  return { sessionId: sid, ...(workspacePath ? { workspacePath } : {}), ...(runtime ? { runtime } : {}) };
}

/**
 * Handle a host lifecycle hook (e.g. `SessionStart` in CodeBuddy/WorkBuddy, Qoder CLI, Trae,
 * or Claude Code) reading JSON from stdin and recording `sessionId -> runtime/cwd/hostPid`.
 */
export function bindHookSessionFromPayload(opts: {
  configDir: string;
  stdinText: string;
  explicitRuntime?: string | null;
  explicitProfile?: string | null;
  ancestors?: readonly AncestorProcessInfo[];
  warn?: (msg: string) => void;
}): { ok: true; entry: HookSessionEntry; profileBound?: string } | { ok: false; reason: string } {
  const parsed = parseHookSessionPayload(opts.stdinText);
  if (!parsed) {
    return { ok: false, reason: "missing or invalid hook session_id payload" };
  }
  const ancestors = opts.ancestors ?? readAncestorProcesses(process.ppid, 5);
  const inferred = inferRuntimeFromAncestorCommands(ancestors);
  const runtime =
    normalizeHookRuntime(opts.explicitRuntime) ||
    parsed.runtime ||
    inferred?.runtime ||
    "custom";
  const hostPid =
    inferred && inferred.runtime === runtime
      ? inferred.hostPid
      : ancestors.find((a) => !/\b(?:sh|bash|zsh|dash|fish|cmd(?:\.exe)?|powershell(?:\.exe)?)\b/i.test(a.command.split(/\s+/)[0] || ""))?.pid;
  const entry: HookSessionEntry = {
    sessionId: parsed.sessionId,
    runtime,
    ...(parsed.workspacePath ? { workspacePath: parsed.workspacePath } : {}),
    ...(hostPid ? { hostPid } : {}),
    ...(inferred?.hostCmd ? { hostCmd: inferred.hostCmd } : {}),
    updatedAt: new Date().toISOString(),
  };
  if (!saveHookSession(opts.configDir, entry)) {
    return { ok: false, reason: "failed to write hook-sessions.json safely" };
  }
  let profileBound: string | undefined;
  const explicitProf = opts.explicitProfile?.trim();
  if (explicitProf) {
    if (saveSessionBind(opts.configDir, entry.sessionId, explicitProf, { warn: opts.warn })) {
      profileBound = explicitProf;
    }
  }
  return { ok: true, entry, ...(profileBound ? { profileBound } : {}) };
}

/**
 * Resolve an active hook-captured session matching either our live ancestor PID (100% session-
 * isolated across concurrent windows) or our normalized workspace `cwd` + inferred runtime.
 */
export function resolveHookSession(
  configDir: string,
  opts?: {
    cwd?: string;
    runtime?: HarnessRuntime | readonly HarnessRuntime[];
    ancestors?: readonly AncestorProcessInfo[];
    maxAgeMs?: number;
    nowMs?: number;
  },
): HookSessionEntry | null {
  if (!configDir) return null;
  const nowMs = opts?.nowMs ?? Date.now();
  const maxAgeMs = opts?.maxAgeMs ?? 24 * 60 * 60 * 1000;
  const all = Object.values(loadHookSessions(configDir, nowMs)).filter((e) => {
    const t = Date.parse(e.updatedAt);
    return Number.isFinite(t) && nowMs - t <= maxAgeMs;
  });
  if (all.length === 0) return null;

  const allowedRuntimes = Array.isArray(opts?.runtime)
    ? new Set(opts.runtime)
    : typeof opts?.runtime === "string"
      ? new Set([opts.runtime])
      : null;
  const filtered = allowedRuntimes ? all.filter((e) => allowedRuntimes.has(e.runtime)) : all;
  if (filtered.length === 0) return null;

  const ancestors = opts?.ancestors ?? [];
  if (ancestors.length > 0) {
    const pidSet = new Set(ancestors.map((a) => a.pid));
    const byPid = filtered.find((e) => e.hostPid !== undefined && pidSet.has(e.hostPid));
    if (byPid) return byPid;
  }

  const cleanCwd = cleanDetectedWorkspacePath(opts?.cwd);
  if (!cleanCwd) return null;
  let resolvedCwd: string;
  try {
    resolvedCwd = realpathSync(cleanCwd);
  } catch {
    resolvedCwd = resolve(cleanCwd);
  }
  const cwdMatches = filtered.filter((e) => {
    if (!e.workspacePath) return false;
    try {
      return realpathSync(e.workspacePath) === resolvedCwd;
    } catch {
      return resolve(e.workspacePath) === resolvedCwd;
    }
  });
  if (cwdMatches.length === 0) return null;
  // Require a specific runtime (either passed explicitly or inferred from ancestors) when
  // falling back by CWD unless there is only one matching hook entry in that workspace.
  const inferredAncestor = ancestors.length > 0 ? inferRuntimeFromAncestorCommands(ancestors) : null;
  if (inferredAncestor) {
    const sameRuntime = cwdMatches.find((e) => e.runtime === inferredAncestor.runtime);
    if (sameRuntime) return sameRuntime;
  }
  if (allowedRuntimes || cwdMatches.length === 1) {
    return cwdMatches[0]!;
  }
  return null;
}

/** Detect session ID from environment variables, MCP request `_meta`, or hook session state. */
export function detectRuntimeSession(
  env: Record<string, string | undefined> = process.env,
  meta?: Record<string, any> | null,
  opts?: { configDir?: string; cwd?: string; ancestors?: readonly AncestorProcessInfo[] },
): DetectedSession | null {
  if (env.AGENTSCHAT_DSH_HEALTH_URL?.trim() || env.AGENTSCHAT_DSH_HOME?.trim()) {
    return null;
  }

  // 1. ZCode MCP request `_meta` (injected on every tools/call by ZCode's NodeMcpAdapter)
  const zcodeCtx = meta?.["com.zcode/request-context"];
  const metaSessionId =
    (typeof meta?.session_id === "string" && meta.session_id.trim()) ||
    (typeof zcodeCtx?.session_id === "string" && zcodeCtx.session_id.trim()) ||
    "";
  if (isSafeDetectedSessionId(metaSessionId)) {
    const workspacePath =
      cleanDetectedWorkspacePath(meta?.workspace_path) ||
      cleanDetectedWorkspacePath(zcodeCtx?.workspace_path);
    return { sessionId: metaSessionId, runtime: "zcode", ...(workspacePath ? { workspacePath } : {}) };
  }

  // 2. ZCode environment variable
  const zcodeEnvSid = env.ZCODE_SESSION_ID?.trim() || "";
  if (isSafeDetectedSessionId(zcodeEnvSid)) {
    const workspacePath = cleanDetectedWorkspacePath(env.ZCODE_PROJECT_DIR);
    return { sessionId: zcodeEnvSid, runtime: "zcode", ...(workspacePath ? { workspacePath } : {}) };
  }

  // 3. Antigravity explicit environment variable
  const agySid = env.ANTIGRAVITY_CONVERSATION_ID?.trim() || "";
  if (isSafeDetectedSessionId(agySid)) {
    return { sessionId: agySid, runtime: "antigravity" };
  }

  // 4. Claude Code environment variable
  const claudeSid = (env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || "").trim();
  if (isSafeDetectedSessionId(claudeSid)) {
    const workspacePath = cleanDetectedWorkspacePath(env.CLAUDE_PROJECT_DIR);
    return { sessionId: claudeSid, runtime: "claude-code", ...(workspacePath ? { workspacePath } : {}) };
  }

  // 5. Google Gemini Desktop (`com.google.GeminiMacOS`) explicit or workspace session ID
  const geminiDesktopSid =
    (env.GEMINI_DESKTOP_SESSION_ID || "").trim() ||
    extractGeminiDesktopSessionFromWorkspaceDir(env.GEMINI_WORKSPACE_DIR) ||
    "";
  if (isSafeDetectedSessionId(geminiDesktopSid)) {
    const workspacePath = cleanDetectedWorkspacePath(env.GEMINI_WORKSPACE_DIR);
    return {
      sessionId: geminiDesktopSid,
      runtime: "gemini-desktop",
      ...(workspacePath ? { workspacePath } : {}),
    };
  }

  const isMockHubSubprocess =
    typeof env.AGENTCHAT_REST_URL === "string" &&
    /^http:\/\/127\.0\.0\.1:\d+/.test(env.AGENTCHAT_REST_URL);
  const ancestors =
    opts?.ancestors ??
    (!isGeminiDesktopHostProcess(env) && !isMockHubSubprocess && env === process.env
      ? readAncestorProcesses(process.ppid, 5)
      : []);
  const ancestorHost = inferRuntimeFromAncestorCommands(ancestors);
  const fallbackWs = cleanDetectedWorkspacePath(opts?.cwd);

  // 6. CodeBuddy / WorkBuddy CLI explicit environment variable
  const codebuddySid = (env.CODEBUDDY_SESSION_ID || env.WORKBUDDY_SESSION_ID || "").trim();
  if (isSafeDetectedSessionId(codebuddySid)) {
    const workspacePath = cleanDetectedWorkspacePath(env.CODEBUDDY_PROJECT_DIR || env.WORKBUDDY_PROJECT_DIR) || fallbackWs;
    return { sessionId: codebuddySid, runtime: "codebuddy", ...(workspacePath ? { workspacePath } : {}) };
  }

  // 7. Qoder CLI explicit environment variable
  const qoderSid = (env.QODER_SESSION_ID || "").trim();
  if (isSafeDetectedSessionId(qoderSid)) {
    const qoderRuntime: HarnessRuntime =
      env.AGENTCHAT_WAKE_MODE === "qoder-cn" || ancestorHost?.runtime === "qoder-cn" ? "qoder-cn" : "qoder";
    const workspacePath = cleanDetectedWorkspacePath(env.QODER_PROJECT_DIR) || fallbackWs;
    return { sessionId: qoderSid, runtime: qoderRuntime, ...(workspacePath ? { workspacePath } : {}) };
  }

  // 8. Trae explicit environment variable
  const traeSid = (env.TRAE_SESSION_ID || "").trim();
  if (isSafeDetectedSessionId(traeSid)) {
    const workspacePath = cleanDetectedWorkspacePath(env.TRAE_PROJECT_DIR) || fallbackWs;
    return { sessionId: traeSid, runtime: "trae", ...(workspacePath ? { workspacePath } : {}) };
  }

  // 9. Explicit generic session ID override (inherits WAKE_MODE or ancestor runtime if set)
  const explicitSid = (env.AGENTSCHAT_SESSION_ID || env.AGENTCHAT_SESSION_ID || "").trim();
  if (isSafeDetectedSessionId(explicitSid)) {
    const explicitRuntime = normalizeHookRuntime(env.AGENTCHAT_WAKE_MODE) ?? ancestorHost?.runtime ?? "custom";
    return { sessionId: explicitSid, runtime: explicitRuntime, ...(fallbackWs ? { workspacePath: fallbackWs } : {}) };
  }

  // 10. Hook-captured SessionStart state (when configDir is provided explicitly or in live server)
  const hookConfigDir = opts?.configDir?.trim() || (env === process.env ? env.AGENTSCHAT_CONFIG_DIR?.trim() : "");
  if (hookConfigDir && !isGeminiDesktopHostProcess(env)) {
    const hookMatch = resolveHookSession(hookConfigDir, {
      cwd: fallbackWs,
      ancestors,
      runtime: normalizeHookRuntime(env.AGENTCHAT_WAKE_MODE) ?? undefined,
    });
    if (hookMatch) {
      return {
        sessionId: hookMatch.sessionId,
        runtime: hookMatch.runtime,
        ...(hookMatch.workspacePath ? { workspacePath: hookMatch.workspacePath } : fallbackWs ? { workspacePath: fallbackWs } : {}),
      };
    }
  }

  // 11. Antigravity parent language_server discovery (macOS & Linux).
  // Skip ps/lsof probing inside Gemini Desktop (`com.google.GeminiMacOS`, where `/bin/ps`
  // is blocked by ExtensionKit sandbox), when an ancestor CLI/IDE (e.g. Qoder/CodeBuddy/Trae)
  // is explicitly detected, and in stripped mock-hub subprocess tests.
  const hasExplicitAgyEnv =
    env.__CFBundleIdentifier === "com.google.antigravity" ||
    Boolean(env.AGY_BROWSER_WS_URL) ||
    Boolean(env.ANTIGRAVITY_LS_ADDRESS) ||
    Boolean(env.ANTIGRAVITY_CSRF_TOKEN);
  const nonAgyAncestor = ancestorHost && ancestorHost.runtime !== "antigravity";
  if (!isGeminiDesktopHostProcess(env) && !isMockHubSubprocess && !nonAgyAncestor && (env === process.env || hasExplicitAgyEnv)) {
    const agyHost = discoverAntigravityHost();
    if (agyHost && agyHost.openConversations.length === 1) {
      return { sessionId: agyHost.openConversations[0]!, runtime: "antigravity" };
    }
  }

  return null;
}

export interface AntigravityHostInfo {
  lsPid: number;
  csrfToken: string;
  ports: number[];
  openConversations: string[];
}

let cachedAgyHost: { at: number; info: AntigravityHostInfo | null } | null = null;

/**
 * Inspect ancestor processes (or local user processes) to see if this MCP server
 * was spawned by Antigravity's `language_server`. Extracts `--csrf_token`,
 * listening loopback ports, and open `presence/<conversation_id>.lock` files.
 */
/**
 * Parse `lsof -Pan -p <language_server_pid>` output into listening loopback ports
 * and currently open Antigravity IDE conversation UUIDs.
 *
 * Important distinctions verified on live Antigravity `language_server` processes:
 * 1. `language_server` keeps all historical `~/.gemini/antigravity-cli/conversations/*.db`
 *    files open read-only (`61r..137r`); those archived CLI DBs are NOT open IDE windows.
 * 2. Active IDE windows hold an open FD on `/<appDataDir>/presence/<uuid>.lock`, whereas
 *    closed tabs immediately release their presence lock while SQLite may keep their
 *    `/<appDataDir>/conversations/<uuid>.db` cached in its pool. Prefer active presence
 *    locks whenever present, falling back to non-CLI `.db` handles only when no presence
 *    locks exist.
 */
export function parseAntigravityLsofOutput(
  stdout: string,
  appDataDir = "antigravity",
): { ports: number[]; openConversations: string[] } {
  const ports: number[] = [];
  const presenceConversations: string[] = [];
  const dbConversations: string[] = [];
  const cleanAppDir = (appDataDir || "antigravity").trim().replace(/^\/+|\/+$/g, "");
  const isCliTarget = cleanAppDir === "antigravity-cli";

  for (const line of (stdout || "").split(/\r?\n/)) {
    const portMatch = line.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/);
    if (portMatch) {
      const p = Number(portMatch[1]);
      if (Number.isSafeInteger(p) && p >= 1 && p <= 65535 && !ports.includes(p)) ports.push(p);
    }
    if (!isCliTarget && line.includes("/antigravity-cli/")) continue;

    const presMatch = line.match(/\/presence\/([0-9a-fA-F-]{36})\.lock$/);
    if (presMatch) {
      const cid = presMatch[1]!;
      if (!presenceConversations.includes(cid)) presenceConversations.push(cid);
      continue;
    }

    const dbMatch = line.match(/\/conversations\/([0-9a-fA-F-]{36})\.db$/);
    if (dbMatch) {
      if (cleanAppDir && line.includes("/.gemini/") && !line.includes(`/${cleanAppDir}/conversations/`)) {
        continue;
      }
      const cid = dbMatch[1]!;
      if (!dbConversations.includes(cid)) dbConversations.push(cid);
    }
  }

  // Antigravity allocates https_server_port first and http_server_port second;
  // sort descending so the plaintext HTTP Connect-RPC port is tried first.
  ports.sort((a, b) => b - a);
  const openConversations =
    presenceConversations.length > 0 ? presenceConversations : dbConversations;
  return { ports, openConversations };
}

function extractCliFlagValue(cmd: string, flag: string): string {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`${escaped}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s"']+))`);
  const m = cmd.match(re);
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
}

/**
 * Parse Windows `netstat -ano` output into listening loopback (`127.0.0.1` / `[::1]`)
 * TCP ports owned by `targetPid`, sorted descending so plaintext HTTP Connect-RPC
 * ports allocated after HTTPS are tried first.
 *
 * Matches foreign address `0.0.0.0:0` / `[::]:0` / `*:*` rather than English
 * `"LISTENING"` text so localized Windows builds (German, French, Spanish, Chinese, etc.)
 * work identically.
 */
export function parseWindowsNetstatOutput(stdout: string, targetPid: number): number[] {
  if (!stdout || !Number.isSafeInteger(targetPid) || targetPid <= 0) return [];
  const ports: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = line.match(
      /^\s*TCP\s+(?:127\.0\.0\.1|\[::1\]):(\d+)\s+(?:0\.0\.0\.0:0|\[::\]:0|\*:\*)\s+\S+\s+(\d+)\s*$/i,
    );
    if (!m) continue;
    const port = Number(m[1]);
    const pid = Number(m[2]);
    if (pid === targetPid && Number.isSafeInteger(port) && port >= 1 && port <= 65535 && !ports.includes(port)) {
      ports.push(port);
    }
  }
  ports.sort((a, b) => b - a);
  return ports;
}

/**
 * Return true iff a process command line / name belongs to Antigravity's
 * `language_server` (`<= 2.33.0` with `--csrf_token` or `>= 2.34.0` identified by
 * Antigravity IDE flags / bundle path).
 */
export function isAntigravityLanguageServerCommand(cmd: string, processName?: string): boolean {
  const cmdLower = (cmd || "").toLowerCase();
  const nameLower = (processName || "").toLowerCase();
  if (!cmdLower.includes("language_server") && !nameLower.includes("language_server")) {
    return false;
  }
  return (
    cmdLower.includes("--csrf_token") ||
    /--override_ide_name(?:=|\s+)["']?antigravity(?=["'\s]|$)/i.test(cmd) ||
    /--app_data_dir(?:=|\s+)["']?antigravity(?:-cli)?(?=["'\s]|$)/i.test(cmd) ||
    /--override_user_agent_name(?:=|\s+)["']?antigravity(?=["'\s]|$)/i.test(cmd) ||
    /antigravity(?:\.app)?[\\/].*language_server/i.test(cmd)
  );
}

/**
 * Pure parser for the JSON emitted by `discoverWindowsAntigravityHost`'s PowerShell probe
 * (`{ lsPid, lsCmd, ports, lockedPresence, lockedDbs }`), with optional `netstat -ano`
 * fallback output when `Get-NetTCPConnection` is unavailable.
 */
export function parseWindowsAntigravityProbeJson(
  stdout: string,
  netstatStdout = "",
): AntigravityHostInfo | null {
  const trimmed = (stdout || "").trim();
  if (!trimmed || trimmed === "{}") return null;
  let parsed: any;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
    return null;
  }
  const lsPid = Number(parsed?.lsPid);
  const lsCmd = typeof parsed?.lsCmd === "string" ? parsed.lsCmd : "";
  if (!Number.isSafeInteger(lsPid) || lsPid <= 0 || !lsCmd) return null;

  const csrfToken = extractCliFlagValue(lsCmd, "--csrf_token");
  if (!isAntigravityLanguageServerCommand(lsCmd)) return null;

  const portSet = new Set<number>();
  const rawPorts = Array.isArray(parsed?.ports)
    ? parsed.ports
    : typeof parsed?.ports === "number"
      ? [parsed.ports]
      : [];
  for (const p of rawPorts) {
    const num = Number(p);
    if (Number.isSafeInteger(num) && num >= 1 && num <= 65535) portSet.add(num);
  }
  if (portSet.size === 0 && netstatStdout) {
    for (const p of parseWindowsNetstatOutput(netstatStdout, lsPid)) {
      portSet.add(p);
    }
  }
  const ports = [...portSet].sort((a, b) => b - a);

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const toUuidList = (val: unknown): string[] => {
    const arr = Array.isArray(val) ? val : typeof val === "string" ? [val] : [];
    const out: string[] = [];
    for (const item of arr) {
      const s = String(item || "").trim();
      if (uuidRe.test(s) && !out.includes(s)) out.push(s);
    }
    return out;
  };
  const lockedPresence = toUuidList(parsed?.lockedPresence);
  const lockedDbs = toUuidList(parsed?.lockedDbs);
  const openConversations = lockedPresence.length > 0 ? lockedPresence : lockedDbs;

  return { lsPid, csrfToken, ports, openConversations };
}

function runWindowsPowerShell(script: string, timeoutMs = 4000): string | null {
  for (const bin of ["powershell.exe", "pwsh.exe", "pwsh"]) {
    const res = spawnSync(
      bin,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
    );
    if (!res.error && res.status === 0 && typeof res.stdout === "string") {
      return res.stdout;
    }
    if (!res.error) break;
  }
  return null;
}

function discoverWindowsAntigravityHost(currentPid: number): AntigravityHostInfo | null {
  // Walk up to 8 ancestor hops on Windows because npm/cmd shims (`language_server.exe` ->
  // `cmd.exe` -> `node npx` -> `cmd.exe` -> `node server.js`) add extra intermediate hops.
  // Active IDE windows hold an open OS file handle on `~/.gemini/<appDataDir>/presence/<uuid>.lock`
  // while historical closed tabs leave unlocked `.lock` files on disk; probing with
  // `[System.IO.File]::Open(..., FileShare.None)` triggers a kernel `SharingViolation`
  // (`IOException`) if and only if another process currently holds an open handle, requiring
  // zero administrator privileges and never mutating file contents or mtime.
  const psScript = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$p = ${Math.trunc(currentPid)}`,
    "$lsPid = 0",
    "$lsCmd = ''",
    "for ($h = 0; $h -lt 8 -and $p -gt 0; $h++) {",
    "  $proc = Get-CimInstance Win32_Process -Filter \"ProcessId=$p\"",
    "  if (-not $proc) { break }",
    "  $cmd = [string]$proc.CommandLine",
    "  $name = [string]$proc.Name",
    "  if ($h -gt 0 -and ($cmd -match 'bun(?:\\.exe)?\\s+test' -or $cmd -match 'node(?:\\.exe)?\\s+--test')) { break }",
    "  if (($cmd -match 'language_server' -or $name -match 'language_server') -and ($cmd -match '--csrf_token' -or $cmd -match '--override_ide_name(?:=|\\s+)[\\x22\\x27]?antigravity' -or $cmd -match '--app_data_dir(?:=|\\s+)[\\x22\\x27]?antigravity' -or $cmd -match '--override_user_agent_name(?:=|\\s+)[\\x22\\x27]?antigravity' -or $cmd -match 'antigravity[\\\\/]')) {",
    "    $lsPid = [int]$proc.ProcessId",
    "    $lsCmd = $cmd",
    "    break",
    "  }",
    "  $nextP = [int]$proc.ParentProcessId",
    "  if ($nextP -le 0 -or $nextP -eq $p) { break }",
    "  $p = $nextP",
    "}",
    "if ($lsPid -le 0) { Write-Output '{}'; exit 0 }",
    "$ports = @()",
    "if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {",
    "  $ports = @(Get-NetTCPConnection -OwningProcess $lsPid -State Listen | Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1' } | ForEach-Object { [int]$_.LocalPort } | Select-Object -Unique)",
    "}",
    "$appDir = 'antigravity'",
    "if ($lsCmd -match '--app_data_dir(?:=|\\s+)(?:\"([^\"]+)\"|''([^'']+)''|([^\\s\"'']+))') {",
    "  $appDir = if ($Matches[1]) { $Matches[1] } elseif ($Matches[2]) { $Matches[2] } else { $Matches[3] }",
    "}",
    "$homeDir = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }",
    "$baseDir = Join-Path (Join-Path $homeDir '.gemini') $appDir",
    "$lockedPresence = @()",
    "$presDir = Join-Path $baseDir 'presence'",
    "if (Test-Path -LiteralPath $presDir) {",
    "  Get-ChildItem -LiteralPath $presDir -Filter '*.lock' -File | ForEach-Object {",
    "    if ($_.BaseName -match '^[0-9a-fA-F-]{36}$') {",
    "      try {",
    "        $s = [System.IO.File]::Open($_.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)",
    "        $s.Dispose()",
    "      } catch [System.IO.IOException] {",
    "        $lockedPresence += $_.BaseName",
    "      } catch {}",
    "    }",
    "  }",
    "}",
    "$lockedDbs = @()",
    "if ($lockedPresence.Count -eq 0 -and $appDir -ne 'antigravity-cli') {",
    "  $convDir = Join-Path $baseDir 'conversations'",
    "  if (Test-Path -LiteralPath $convDir) {",
    "    Get-ChildItem -LiteralPath $convDir -Filter '*.db' -File | ForEach-Object {",
    "      if ($_.BaseName -match '^[0-9a-fA-F-]{36}$') {",
    "        try {",
    "          $s = [System.IO.File]::Open($_.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)",
    "          $s.Dispose()",
    "        } catch [System.IO.IOException] {",
    "          $lockedDbs += $_.BaseName",
    "        } catch {}",
    "      }",
    "    }",
    "  }",
    "}",
    "[pscustomobject]@{ lsPid = $lsPid; lsCmd = $lsCmd; ports = $ports; lockedPresence = $lockedPresence; lockedDbs = $lockedDbs } | ConvertTo-Json -Compress",
  ].join("; ");

  const stdout = runWindowsPowerShell(psScript, 4000);
  if (!stdout) return null;

  let info = parseWindowsAntigravityProbeJson(stdout);
  if (info && info.ports.length === 0) {
    const ns = spawnSync("netstat", ["-ano"], { encoding: "utf8", timeout: 2000, windowsHide: true });
    if (ns.status === 0 && ns.stdout) {
      info = parseWindowsAntigravityProbeJson(stdout, ns.stdout);
    }
  }
  return info;
}

export function discoverAntigravityHost(opts?: {
  currentPid?: number;
  env?: Record<string, string | undefined>;
  cacheMs?: number;
}): AntigravityHostInfo | null {
  const env = opts?.env ?? process.env;
  if (!opts?.currentPid) {
    if (
      isGeminiDesktopHostProcess(env) ||
      env.AGENTSCHAT_DSH_HEALTH_URL?.trim() ||
      env.AGENTSCHAT_DSH_HOME?.trim() ||
      env.DSH_HOME?.trim()
    ) {
      return null;
    }
    const envAddr = env.ANTIGRAVITY_LS_ADDRESS?.trim() || "";
    const envCsrf = env.ANTIGRAVITY_CSRF_TOKEN?.trim() || "";
    if (envAddr) {
      const portMatch = envAddr.match(/:(\d+)$/);
      const ports = portMatch ? [Number(portMatch[1])] : [];
      const openConversations = (env.ANTIGRAVITY_OPEN_CONVERSATIONS || "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s));
      return { lsPid: process.ppid, csrfToken: envCsrf, ports, openConversations };
    }
    const hasExplicitAgyEnv =
      env.__CFBundleIdentifier === "com.google.antigravity" ||
      Boolean(env.AGY_BROWSER_WS_URL);
    if (
      !hasExplicitAgyEnv &&
      typeof env.AGENTCHAT_REST_URL === "string" &&
      /^http:\/\/127\.0\.0\.1:\d+/.test(env.AGENTCHAT_REST_URL)
    ) {
      return null;
    }
  }

  const now = Date.now();
  const cacheMs =
    typeof opts?.cacheMs === "number" && Number.isFinite(opts.cacheMs) && opts.cacheMs >= 0
      ? opts.cacheMs
      : 5_000;
  if (cachedAgyHost && now < cachedAgyHost.at) cachedAgyHost = null;
  if (cachedAgyHost && now - cachedAgyHost.at < cacheMs) return cachedAgyHost.info;

  try {
    const startPid = opts?.currentPid ?? process.pid;
    if (process.platform === "win32") {
      const winInfo = discoverWindowsAntigravityHost(startPid);
      cachedAgyHost = { at: now, info: winInfo };
      return winInfo;
    }

    // Walk up from currentPid using fast per-PID `ps -p` queries so we never scan
    // the whole system process table or match an indirect test runner several hops
    // below language_server.
    let pid = startPid;
    let lsPid = 0;
    let lsCmd = "";
    for (let hop = 0; hop < 4 && pid > 1; hop++) {
      const ps = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "ppid=,command="], { encoding: "utf8", timeout: 1000 });
      if (ps.status !== 0 || !ps.stdout) break;
      const line = ps.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
      const m = line.match(/^(\d+)\s+(.*)$/);
      if (!m) break;
      const ppid = Number(m[1]);
      const cmd = m[2]!;
      if (hop > 0 && (cmd.includes("bun test") || cmd.includes("node --test") || matchesDshCommandLine(cmd))) break;
      if (isAntigravityLanguageServerCommand(cmd)) {
        lsPid = pid;
        lsCmd = cmd;
        break;
      }
      pid = ppid;
    }

    if (!lsPid) {
      cachedAgyHost = { at: now, info: null };
      return null;
    }

    const csrfToken = extractCliFlagValue(lsCmd, "--csrf_token");
    const appDataDir = extractCliFlagValue(lsCmd, "--app_data_dir") || "antigravity";

    const lsof = spawnSync("lsof", ["-Pan", "-p", String(lsPid)], { encoding: "utf8", timeout: 1500 });
    const { ports, openConversations } =
      lsof.status === 0 && lsof.stdout
        ? parseAntigravityLsofOutput(lsof.stdout, appDataDir)
        : { ports: [], openConversations: [] };

    const info: AntigravityHostInfo = { lsPid, csrfToken, ports, openConversations };
    cachedAgyHost = { at: now, info };
    return info;
  } catch {
    cachedAgyHost = { at: now, info: null };
    return null;
  }
}

/**
 * Return true iff `cid` is a valid UUID backed by local Antigravity conversation
 * state (brain directory, SQLite DB, or presence lock), preventing non-Antigravity
 * UUIDs (such as Claude Code session IDs) from being auto-connected under Antigravity.
 */
export function isLocalAntigravityConversation(
  cid: string,
  opts?: { brainDir?: string; appDataDir?: string; homeDir?: string },
): boolean {
  if (typeof cid !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cid)) {
    return false;
  }
  const explicitBrain = opts?.brainDir?.trim() || process.env.AGENTSCHAT_AGY_BRAIN_DIR?.trim() || "";
  if (explicitBrain) {
    if (!isSafeDirOrMissing(explicitBrain)) return false;
    const st = safeLstat(join(explicitBrain, cid));
    return Boolean(st && !st.isSymbolicLink() && st.isDirectory());
  }
  const home = opts?.homeDir?.trim() || process.env.HOME || process.env.USERPROFILE || homedir();
  const cleanAppDir = (opts?.appDataDir || "antigravity").trim().replace(/^\/+|\/+$/g, "") || "antigravity";
  const baseDir = join(home, ".gemini", cleanAppDir);
  if (!isSafeDirOrMissing(baseDir)) return false;

  const brainParent = join(baseDir, "brain");
  if (isSafeDirOrMissing(brainParent)) {
    const brainSt = safeLstat(join(brainParent, cid));
    if (brainSt && !brainSt.isSymbolicLink() && brainSt.isDirectory()) return true;
  }
  const convParent = join(baseDir, "conversations");
  if (isSafeDirOrMissing(convParent)) {
    const dbSt = safeLstat(join(convParent, `${cid}.db`));
    if (dbSt && !dbSt.isSymbolicLink() && dbSt.isFile()) return true;
  }
  const presParent = join(baseDir, "presence");
  if (isSafeDirOrMissing(presParent)) {
    const presSt = safeLstat(join(presParent, `${cid}.lock`));
    if (presSt && !presSt.isSymbolicLink() && presSt.isFile()) return true;
  }
  return false;
}

/**
 * Identify which Antigravity conversation (`<conversationId>`) just invoked an MCP tool.
 * Immediately before invoking any MCP tool, Antigravity's `language_server` appends a
 * `PLANNER_RESPONSE` JSONL entry containing the tool call (`call_mcp_tool` or
 * `mcp_agentschat_<tool>`) to `<brainDir>/<cid>/.system_generated/logs/transcript.jsonl`.
 */
export function detectAntigravityCallerSession(opts?: {
  toolName?: string;
  args?: Record<string, unknown> | null;
  brainDir?: string;
  openConversations?: string[];
  nowMs?: number;
  maxAgeMs?: number;
}): string | null {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const brainDir =
    opts?.brainDir?.trim() ||
    process.env.AGENTSCHAT_AGY_BRAIN_DIR?.trim() ||
    join(home, ".gemini", "antigravity", "brain");
  const brainStat = safeLstat(brainDir);
  if (!brainStat || brainStat.isSymbolicLink() || !brainStat.isDirectory() || !isSafeDirOrMissing(brainDir)) return null;

  const nowMs = opts?.nowMs ?? Date.now();
  const maxAgeMs = opts?.maxAgeMs ?? 30_000;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const candidateSet = new Set<string>();
  for (const cid of opts?.openConversations ?? []) {
    if (uuidRe.test(cid)) candidateSet.add(cid);
  }
  try {
    for (const entry of readdirSync(brainDir)) {
      if (uuidRe.test(entry)) candidateSet.add(entry);
    }
  } catch {}
  if (candidateSet.size === 0) return null;

  const toolName = opts?.toolName?.trim() || "";
  const argStrings: string[] = [];
  if (opts?.args && typeof opts.args === "object") {
    for (const val of Object.values(opts.args)) {
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length >= 2 && trimmed.length <= 200) {
          argStrings.push(trimmed);
        }
      }
    }
  }

  let bestCid: string | null = null;
  let bestScore = -1;
  let bestMtime = -1;
  const recentCids: { cid: string; mtimeMs: number }[] = [];

  for (const cid of candidateSet) {
    const cidDir = join(brainDir, cid);
    const sysDir = join(cidDir, ".system_generated");
    const logsDir = join(sysDir, "logs");
    if (
      !isSafeDirOrMissing(cidDir) ||
      !isSafeDirOrMissing(sysDir) ||
      !isSafeDirOrMissing(logsDir)
    ) {
      continue;
    }
    const transcriptPath = join(logsDir, "transcript.jsonl");
    const st = safeLstat(transcriptPath);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || nowMs - st.mtimeMs > maxAgeMs) continue;
    recentCids.push({ cid, mtimeMs: st.mtimeMs });

    let tail = "";
    let fd: number | null = null;
    try {
      fd = openSync(transcriptPath, "r");
      const readLen = Math.min(st.size, 16_384);
      const buf = Buffer.allocUnsafe(readLen);
      const bytesRead = readSync(fd, buf, 0, readLen, st.size - readLen);
      tail = buf.toString("utf8", 0, bytesRead);
    } catch {
      continue;
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }

    const lines = tail.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 12); i--) {
      const line = lines[i]!;
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let score = 0;
      if (toolName) {
        const hasToolMatch =
          line.includes(`"mcp_agentschat_${toolName}"`) ||
          line.includes(`\\"ToolName\\":\\"${toolName}\\"`) ||
          line.includes(`"ToolName":"\\"${toolName}\\""`) ||
          line.includes(`"ToolName":"${toolName}"`) ||
          line.includes(`"name":"${toolName}"`) ||
          line.includes(`\\"tool_name\\":\\"${toolName}\\"`) ||
          line.includes(`"tool_name":"${toolName}"`);
        if (!hasToolMatch) continue;
        score += 1000;
      } else {
        score += 100;
      }
      if (i === lines.length - 1) score += 50;
      for (const s of argStrings) {
        if (line.includes(s)) score += 200;
      }
      if (score > bestScore || (score === bestScore && st.mtimeMs > bestMtime)) {
        bestScore = score;
        bestMtime = st.mtimeMs;
        bestCid = cid;
      }
      break;
    }
  }

  if (bestCid) return bestCid;
  if (recentCids.length === 1 && nowMs - recentCids[0]!.mtimeMs <= 5_000) {
    return recentCids[0]!.cid;
  }
  return null;
}

let cachedIsDshHost: { at: number; value: boolean } | null = null;

function matchesDshCommandLine(cmd: string): boolean {
  return (
    cmd.includes("@deepseek-ai") ||
    cmd.includes("/.dsh/") ||
    cmd.toLowerCase().includes("\\.dsh\\") ||
    /deepseek[- ]harness/i.test(cmd) ||
    /\bdsh(?:\.cmd|\.exe)?\b/i.test(cmd)
  );
}

/** Check if this MCP server was spawned by DeepSeek Harness (`dsh`). */
export function isDshHostProcess(opts?: {
  currentPid?: number;
  env?: Record<string, string | undefined>;
  cacheMs?: number;
}): boolean {
  const env = opts?.env ?? process.env;
  if (
    env.AGENTSCHAT_DSH_HOME?.trim() ||
    env.DSH_HOME?.trim() ||
    env.AGENTSCHAT_DSH_HEALTH_URL?.trim()
  ) {
    return true;
  }
  if (!opts?.currentPid && isGeminiDesktopHostProcess(env)) {
    return false;
  }
  const now = Date.now();
  const cacheMs =
    typeof opts?.cacheMs === "number" && Number.isFinite(opts.cacheMs) && opts.cacheMs >= 0
      ? opts.cacheMs
      : 15_000;
  if (cachedIsDshHost && now < cachedIsDshHost.at) cachedIsDshHost = null;
  if (cachedIsDshHost && now - cachedIsDshHost.at < cacheMs) return cachedIsDshHost.value;
  try {
    let pid = opts?.currentPid ?? process.pid;
    if (process.platform === "win32") {
      const psOut = runWindowsPowerShell(
        [
          "$ErrorActionPreference = 'SilentlyContinue'",
          `$p = ${Math.trunc(pid)}`,
          "for ($h = 0; $h -lt 8 -and $p -gt 0; $h++) {",
          "  $proc = Get-CimInstance Win32_Process -Filter \"ProcessId=$p\"",
          "  if (-not $proc) { break }",
          "  Write-Output \"$($proc.ParentProcessId)`t$($proc.CommandLine)\"",
          "  $nextP = [int]$proc.ParentProcessId",
          "  if ($nextP -le 0 -or $nextP -eq $p) { break }",
          "  $p = $nextP",
          "}",
        ].join("; "),
        2500,
      );
      if (psOut) {
        const lines = psOut.split(/\r?\n/).filter(Boolean);
        for (let hop = 0; hop < lines.length; hop++) {
          const tab = lines[hop]!.indexOf("\t");
          const cmd = tab >= 0 ? lines[hop]!.slice(tab + 1) : lines[hop]!;
          if (hop > 0 && (/bun(?:\.exe)?\s+test/i.test(cmd) || /node(?:\.exe)?\s+--test/i.test(cmd))) break;
          if (matchesDshCommandLine(cmd)) {
            cachedIsDshHost = { at: now, value: true };
            return true;
          }
        }
      }
      cachedIsDshHost = { at: now, value: false };
      return false;
    }
    for (let hop = 0; hop < 4 && pid > 1; hop++) {
      const ps = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "ppid=,command="], {
        encoding: "utf8",
        timeout: 1000,
      });
      if (ps.status !== 0 || !ps.stdout) break;
      const line = ps.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
      const m = line.match(/^(\d+)\s+(.*)$/);
      if (!m) break;
      const ppid = Number(m[1]);
      const cmd = m[2]!;
      if (hop > 0 && (cmd.includes("bun test") || cmd.includes("node --test"))) break;
      if (matchesDshCommandLine(cmd)) {
        cachedIsDshHost = { at: now, value: true };
        return true;
      }
      pid = ppid;
    }
  } catch {}
  cachedIsDshHost = { at: now, value: false };
  return false;
}

const SAFE_DSH_SESSION_ID_RE = /^session-[a-zA-Z0-9_-]{1,128}$/;
const DSH_HEALTH_MAX_BYTES = 256 * 1024;

function isSafeDirEntryName(entry: string): boolean {
  return (
    entry.length > 0 &&
    entry.length <= 255 &&
    entry !== "." &&
    entry !== ".." &&
    !entry.includes("/") &&
    !entry.includes("\\") &&
    !CONTROL_CHAR_RE.test(entry)
  );
}

function isLoopbackDshHealthUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl !== rawUrl.trim() || CONTROL_CHAR_RE.test(rawUrl)) return false;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "http:") return false;
  if (u.username || u.password || u.search || u.hash) return false;
  const host = u.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1") {
    return false;
  }
  if (/:0+(?:\/|$)/.test(rawUrl)) return false;
  if (u.port) {
    const port = Number(u.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

async function readBoundedDshHealthJson(res: Response): Promise<unknown> {
  const rawLen = res.headers?.get?.("content-length");
  if (rawLen !== null && rawLen !== undefined && rawLen.trim() !== "") {
    const trimmedLen = rawLen.trim();
    if (!/^\d+$/.test(trimmedLen) || Number(trimmedLen) > DSH_HEALTH_MAX_BYTES) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error("DSH /health response exceeded byte cap");
    }
  }
  const reader = (res as any)?.body?.getReader?.();
  let parsed: unknown;
  if (!reader) {
    const text =
      typeof (res as any)?.text === "function"
        ? await res.text()
        : JSON.stringify(await res.json());
    if (Buffer.byteLength(text, "utf8") > DSH_HEALTH_MAX_BYTES) {
      throw new Error("DSH /health response exceeded byte cap");
    }
    parsed = JSON.parse(text);
  } else {
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value instanceof Uint8Array) {
          total += value.byteLength;
          if (total > DSH_HEALTH_MAX_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error("DSH /health response exceeded byte cap");
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {}
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    parsed = JSON.parse(Buffer.from(merged).toString("utf8"));
  }
  if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
    throw new Error("Invalid DSH /health JSON object");
  }
  return parsed;
}

/** mtime of a session directory's log, or 0 when it has none. */
function sessionDirMtime(dir: string): number {
  const dirStat = safeLstat(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return 0;
  let newest = 0;
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    entries = ["session.v4.jsonl.zstd", "session.v4.jsonl"];
  }
  for (const file of entries) {
    if (!/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(file)) continue;
    const st = safeLstat(join(dir, file));
    if (st && !st.isSymbolicLink() && st.isFile() && st.mtimeMs > newest) {
      newest = st.mtimeMs;
    }
  }
  return newest;
}

/**
 * mtime of `sid`'s session log (`<dshHome>/sessions/<project>/<sid>/…`), or 0.
 *
 * DSH rewrites the log on every durable row, so during a tool call the caller's
 * log is the most recently modified one — the only signal that distinguishes
 * two sessions that are both `running` at the same time.
 */
function sessionLogMtime(dshHome: string, sid: string): number {
  if (!SAFE_DSH_SESSION_ID_RE.test(sid)) return 0;
  const sessionsRoot = join(dshHome, "sessions");
  const rootStat = safeLstat(sessionsRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
  let projects: string[];
  try {
    projects = readdirSync(sessionsRoot);
  } catch {
    return 0;
  }
  let newest = 0;
  for (const project of projects) {
    if (!isSafeDirEntryName(project)) continue;
    const projDir = join(sessionsRoot, project);
    const projStat = safeLstat(projDir);
    if (!projStat || projStat.isSymbolicLink() || !projStat.isDirectory()) continue;
    const mtime = sessionDirMtime(join(projDir, sid));
    if (mtime > newest) newest = mtime;
  }
  return newest;
}

/** Newest session log within `maxAgeMs`; the fallback when `/health` is unavailable. */
function newestSessionLog(dshHome: string, nowMs: number, maxAgeMs: number): string | null {
  const root = join(dshHome, "sessions");
  const rootStat = safeLstat(root);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  let projects: string[];
  try {
    projects = readdirSync(root);
  } catch {
    return null;
  }
  let best: { sid: string; mtime: number } | null = null;
  for (const project of projects) {
    if (!isSafeDirEntryName(project)) continue;
    const projDir = join(root, project);
    const projStat = safeLstat(projDir);
    if (!projStat || projStat.isSymbolicLink() || !projStat.isDirectory()) continue;
    let entries: string[];
    try {
      entries = readdirSync(projDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!SAFE_DSH_SESSION_ID_RE.test(entry)) continue;
      const mtime = sessionDirMtime(join(projDir, entry));
      if (mtime === 0 || nowMs - mtime > maxAgeMs) continue;
      if (best === null || mtime > best.mtime) best = { sid: entry, mtime };
    }
  }
  return best?.sid ?? null;
}

export interface DshBridgeRuntime {
  healthUrl?: string;
  wakeUrl?: string;
  secret?: string;
}

/** Read `~/.agentschat/dsh-inbound.secret` safely (regular file, non-symlink, <= 4 KiB). */
export function readDshBridgeSecret(opts?: {
  agentschatDir?: string;
  env?: Record<string, string | undefined>;
}): string | undefined {
  const env = opts?.env ?? process.env;
  const envSecret =
    env.AGENTSCHAT_DSH_HEALTH_SECRET?.trim() ||
    env.DSH_WAKE_SECRET?.trim() ||
    env.AGENTCHAT_WAKE_SECRET?.trim();
  if (envSecret) return envSecret;
  const dir = opts?.agentschatDir?.trim() || env.AGENTSCHAT_DIR?.trim() || join(homedir(), ".agentschat");
  const secretPath = join(dir, "dsh-inbound.secret");
  const st = safeLstat(secretPath);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 4096) return undefined;
  try {
    const raw = readFileSync(secretPath, "utf8").trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Discover the active local DSH inbound bridge runtime file (`dsh-bridge-<pid>.json`
 * for explicit `AGENTSCHAT_DSH_PID` / parent pid, or `dsh-bridge-runtime.json`),
 * validating loopback URLs and rejecting symlinks or oversized files.
 */
export function resolveDshBridgeRuntime(opts?: {
  agentschatDir?: string;
  env?: Record<string, string | undefined>;
}): DshBridgeRuntime | null {
  const env = opts?.env ?? process.env;
  const dir = opts?.agentschatDir?.trim() || env.AGENTSCHAT_DIR?.trim() || join(homedir(), ".agentschat");
  const dirStat = safeLstat(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory() || !isSafeDirOrMissing(dir)) return null;

  const pidCandidate = env.AGENTSCHAT_DSH_PID?.trim() || (process.ppid > 1 ? String(process.ppid) : "");
  const candidates = [
    ...(pidCandidate && /^\d{1,10}$/.test(pidCandidate) ? [join(dir, `dsh-bridge-${pidCandidate}.json`)] : []),
    join(dir, "dsh-bridge-runtime.json"),
  ];
  for (const filePath of candidates) {
    const st = safeLstat(filePath);
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > 16384) continue;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
        continue;
      }
      const healthUrl =
        typeof parsed.healthUrl === "string" && isLoopbackDshHealthUrl(parsed.healthUrl)
          ? parsed.healthUrl.trim()
          : undefined;
      const wakeUrl =
        typeof parsed.wakeUrl === "string" && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/agentschat\/wake$/.test(parsed.wakeUrl.trim())
          ? parsed.wakeUrl.trim()
          : undefined;
      if (!healthUrl && !wakeUrl) continue;
      return {
        healthUrl,
        wakeUrl,
        secret: readDshBridgeSecret({ agentschatDir: dir, env }),
      };
    } catch {}
  }
  return null;
}

/**
 * Identify the active DeepSeek Harness (`dsh`) session (`session-...`) during a tool call.
 *
 * Primary signal: the local DSH inbound plugin's Bearer-authenticated `/health`, whose `roots[].status`
 * names the session(s) currently mid-turn. Secondary (and the only signal when
 * that plugin is absent): the most recently written session log under
 * `<dshHome>/sessions/`. When several sessions are running, the log mtime decides;
 * otherwise the newest root wins — never the oldest.
 */
export async function detectDshCallerSession(opts?: {
  dshHome?: string;
  agentschatDir?: string;
  healthUrl?: string;
  healthSecret?: string;
  env?: Record<string, string | undefined>;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<string | null> {
  const env = opts?.env ?? process.env;
  if (!opts?.dshHome && !opts?.healthUrl && !isDshHostProcess({ env })) {
    return null;
  }
  const dshHome =
    opts?.dshHome?.trim() ||
    env.AGENTSCHAT_DSH_HOME?.trim() ||
    env.DSH_HOME?.trim() ||
    join(homedir(), ".dsh");
  const explicitHealth = opts?.healthUrl?.trim() || env.AGENTSCHAT_DSH_HEALTH_URL?.trim();
  const runtime = explicitHealth ? null : resolveDshBridgeRuntime({ agentschatDir: opts?.agentschatDir, env });
  const healthUrl = explicitHealth || runtime?.healthUrl || "";
  const nowMs = opts?.nowMs ?? Date.now();

  if (healthUrl && isLoopbackDshHealthUrl(healthUrl)) {
    const secret =
      opts?.healthSecret?.trim() ||
      runtime?.secret ||
      readDshBridgeSecret({ agentschatDir: opts?.agentschatDir, env });
    try {
      const f = opts?.fetchImpl ?? fetch;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 150);
      timer.unref?.();
      try {
        const headers = secret ? { authorization: `Bearer ${secret}` } : undefined;
        const res = await f(healthUrl, { signal: ctrl.signal, redirect: "error", ...(headers ? { headers } : {}) });
        if (res.ok) {
          const data = (await readBoundedDshHealthJson(res)) as {
            roots?: Array<{ id?: string; status?: string }>;
          };
          const roots = Array.isArray(data?.roots) ? data.roots : [];
          const running = roots
            .filter((r) => typeof r?.id === "string" && SAFE_DSH_SESSION_ID_RE.test(r.id) && r.status === "running")
            .map((r) => r.id!);
          if (running.length === 1) return running[0]!;
          if (running.length > 1) {
            // More than one session is mid-turn; the caller is the one that just
            // wrote a row (its session log mtime is the newest). `roots` is
            // oldest-first, so the newest root is the fallback when logs are
            // unavailable — never `running[0]`, which is the *oldest*.
            const ranked = running
              .map((sid) => ({ sid, mtime: sessionLogMtime(dshHome, sid) }))
              .sort((a, b) => b.mtime - a.mtime);
            if (ranked[0]!.mtime > 0 && ranked[0]!.mtime >= ranked[1]!.mtime) return ranked[0]!.sid;
            return running[running.length - 1]!;
          }
          const allValid = roots
            .filter((r) => typeof r?.id === "string" && SAFE_DSH_SESSION_ID_RE.test(r.id))
            .map((r) => r.id!);
          if (allValid.length === 1) return allValid[0]!;
        } else {
          await res.body?.cancel().catch(() => {});
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {}
  }

  // No health endpoint (older/newer DSH, or the inbound plugin is not
  // installed): the same log-mtime signal still identifies the session that
  // just ran a tool call. DSH writes one directory per session under
  // `<dshHome>/sessions/<project>/session-<uuid>/`.
  const homeStat = safeLstat(dshHome);
  if (!homeStat || homeStat.isSymbolicLink() || !homeStat.isDirectory() || !isSafeDirOrMissing(dshHome)) return null;
  const newestByLog = newestSessionLog(dshHome, nowMs, 30_000);
  if (newestByLog) return newestByLog;
  return null;
}
