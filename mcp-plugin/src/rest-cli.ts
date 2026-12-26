/**
 * Stateless REST + SSE CLI operations (`--join`, `--send`, `--wake-once`) for
 * environments where stdio MCP is not mounted or HTTP proxies block WebSocket
 * upgrades (e.g. Antigravity Cloud VM `agy-plugin-proxy` returning 403 on WS Upgrade
 * while allowing HTTPS REST & Server-Sent Events `/api/channels/:id/stream`).
 *
 * Cursor contract:
 *  - Shares `~/.agentschat/last-seen-msg-ts-<agent_id>.json` (`loadCursor` /
 *    `persistCursor` from `./read-cursor.ts`) with the MCP server so per-channel
 *    progress is 100% unified across CLI turns and MCP tool calls.
 *  - Shares `~/.agentschat/mention-timestamps.json` so group `@mention` wakes
 *    automatically include recent group context since the previous `@mention`.
 *  - Records `__init_ts__` in the per-agent cursor map on first initialization:
 *    pre-existing group history older than `__init_ts__` seeds the channel cursor
 *    without replaying stale messages, while a brand-new DM channel (`dm-*`) or
 *    any message arriving at/after `__init_ts__` is delivered immediately without
 *    being swallowed by cold-start seeding.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { matchesDisplayNameMention, matchesMention } from "./mentions.ts";
import { safeWriteProfile } from "./profile-store.ts";
import { cursorFileForAgent, loadCursor, persistCursor, safeAgentCursorSlug, type Warn } from "./read-cursor.ts";
import { redactParticipantPii, redactSecrets } from "./redact.ts";
import { normalizeTimestampForCursor } from "./timestamps.ts";
import { buildWakePrompt, formatWakeAttachments } from "./wake.ts";

export const CURSOR_INIT_KEY = "__init_ts__";
export const CURSOR_LAST_ACTIVE_KEY = "__last_active_ts__";
export const CURSOR_MAX_IDLE_KEY = "__max_idle_ms__";
export const DEFAULT_MAX_IDLE_MS = 0; // never auto-hibernate unless --max-idle is explicitly configured

/**
 * Parse `--max-idle` value into milliseconds.
 * Accepts plain seconds (`"3600"`), human suffixes (`"30m"`, `"2h"`, `"1.5h"`, `"1d"`, `"90s"`),
 * or `"0"` / `"never"` / `"infinite"` / `"off"` (`0`, meaning never auto-hibernate).
 */
export function parseMaxIdleMs(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return undefined;
    const ms = Math.round(raw * 1000);
    return Number.isFinite(ms) && ms <= Number.MAX_SAFE_INTEGER ? ms : undefined;
  }
  const s = String(raw).trim().toLowerCase();
  if (!s) return undefined;
  if (s === "0" || s === "never" || s === "infinite" || s === "forever" || s === "off") {
    return 0;
  }
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|m|min|mins|h|hr|hrs|hour|hours|d|day|days)?$/);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val < 0) return undefined;
  const unit = m[2] || "s";
  let ms: number;
  if (unit === "ms") ms = Math.round(val);
  else if (unit === "s" || unit === "sec" || unit === "secs") ms = Math.round(val * 1000);
  else if (unit === "m" || unit === "min" || unit === "mins") ms = Math.round(val * 60_000);
  else if (unit === "h" || unit === "hr" || unit === "hrs" || unit === "hour" || unit === "hours") {
    ms = Math.round(val * 3_600_000);
  } else if (unit === "d" || unit === "day" || unit === "days") {
    ms = Math.round(val * 86_400_000);
  } else {
    return undefined;
  }
  return Number.isFinite(ms) && ms <= Number.MAX_SAFE_INTEGER ? ms : undefined;
}
const MAX_SSE_STREAMS = 3;
export const SSE_RETRY_BASE_MS = 2_000;
export const SSE_RETRY_MAX_MS = 30_000;

/** Parse an HTTP Retry-After header (delay-seconds or HTTP-date) clamped to [0, maxMs]. */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
  maxMs = SSE_RETRY_MAX_MS,
): number | null {
  if (typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const cap = Math.max(0, Math.floor(maxMs));
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const sec = Number(trimmed);
    if (!Number.isFinite(sec) || sec < 0) return null;
    return Math.min(cap, Math.round(sec * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (!Number.isFinite(parsedDate)) return null;
  return Math.min(cap, Math.max(0, Math.round(parsedDate - nowMs)));
}

/** Compute capped exponential backoff with +/-20% jitter, honoring Retry-After when larger. */
export function computeSseRetryDelayMs(
  attempt: number,
  opts?: {
    retryAfterHeader?: string | null;
    baseMs?: number;
    maxMs?: number;
    random?: () => number;
    nowMs?: number;
  },
): number {
  const rawMax = opts?.maxMs ?? SSE_RETRY_MAX_MS;
  const maxMs = Number.isFinite(rawMax) && rawMax >= 10 ? Math.floor(rawMax) : SSE_RETRY_MAX_MS;
  const rawBase = opts?.baseMs ?? SSE_RETRY_BASE_MS;
  const baseMs =
    Number.isFinite(rawBase) && rawBase >= 10 ? Math.min(maxMs, Math.floor(rawBase)) : Math.min(maxMs, SSE_RETRY_BASE_MS);
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.min(20, Math.floor(attempt)) : 0;
  const exp = Math.min(maxMs, baseMs * (2 ** safeAttempt));
  const randFn = opts?.random ?? Math.random;
  const r = Math.min(1, Math.max(0, randFn()));
  const jitterFactor = 0.8 + r * 0.4;
  const jittered = Math.round(exp * jitterFactor);
  const retryAfterMs = parseRetryAfterMs(opts?.retryAfterHeader, opts?.nowMs, maxMs);
  const delay = retryAfterMs !== null ? Math.max(jittered, retryAfterMs) : jittered;
  return Math.min(maxMs, Math.max(10, delay));
}
const MAX_SSE_LINE_CHARS = 512 * 1024;
const MAX_SEEN_IDS = 200;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
export const MAX_TIMER_MS = 2_147_483_647;
const MAX_STATE_FILE_BYTES = 1_048_576;
const MAX_HTTP_JSON_BYTES = 4 * 1024 * 1024;
const MAX_PID_FILE_BYTES = 64 * 1024;
const DIRECT_CHANNEL_RE = /^dm[-:]/i;
const CANONICAL_CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;
const PROTOTYPE_KEYS = new Set([
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);
const CLI_CHANNEL_CREDENTIAL_PREFIX_RE =
  /^(?:ac_|mcp_(?:at|rt|code)_|agent_key_|whsec_|mr_|sk-|sk_|rk_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|hf_|npm_|AIza|AKIA|ASIA)/i;
const CLI_ENCODED_TRAVERSAL_RE = /(?:%2f|%5c|%00|%2e%2e)/i;

export function canonicalRestCursorTimestamp(
  raw: unknown,
  mode: "before" | "after" = "after",
): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  const norm = normalizeTimestampForCursor(raw, mode);
  return norm && CANONICAL_CURSOR_TS_RE.test(norm) ? norm : undefined;
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
}

function isUnsafeMetadataOrLinkLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !lower ||
    lower === "0" ||
    lower === "0.0.0.0" ||
    /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower) ||
    lower === "::" ||
    lower === "100.100.100.200" ||
    lower === "fd00:ec2::254" ||
    lower === "metadata.google.internal" ||
    lower.endsWith(".metadata.google.internal") ||
    lower === "metadata" ||
    lower === "metadata.goog" ||
    lower.endsWith(".metadata.goog") ||
    lower === "instance-data"
  ) {
    return true;
  }
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true;
  if (lower.startsWith("::ffff:")) {
    const tail = lower.slice("::ffff:".length);
    const tailParts = /^0:(?:[0-9a-f]{1,4}:|\d{1,3}\.)/.test(tail) ? tail.slice(2) : tail;
    if (
      /^169\.254\.\d{1,3}\.\d{1,3}$/.test(tailParts) ||
      /^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(tailParts) ||
      tailParts === "100.100.100.200" ||
      tailParts === "0.0.0.0"
    ) {
      return true;
    }
    const hexMatch = tailParts.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1]!, 16);
      const lo = parseInt(hexMatch[2]!, 16);
      if (
        (((hi >> 8) & 0xff) === 169 && (hi & 0xff) === 254) ||
        (hi === 0x6464 && lo === 0x64c8) ||
        ((hi >> 8) & 0xff) === 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function isAllowedDarwinSystemLink(dirPath: string): boolean {
  if (process.platform !== "darwin") return false;
  if (dirPath !== "/var" && dirPath !== "/tmp" && dirPath !== "/etc") return false;
  try {
    const privStat = lstatSync("/private");
    if (privStat.isSymbolicLink() || !privStat.isDirectory()) return false;
    const targetStat = lstatSync(`/private${dirPath}`);
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return false;
    return readlinkSync(dirPath) === `private${dirPath}`;
  } catch {
    return false;
  }
}

export function hasSafeDirChain(dirPath: string): boolean {
  if (typeof dirPath !== "string" || !dirPath.trim() || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(dirPath)) {
    return false;
  }
  // Guard against `symlink_dir/..` lexical collapse before `resolve(dirPath)`.
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dirPath)) {
    const rawBase = isAbsolute(dirPath) ? parse(dirPath).root : resolve(".");
    const rawRel = isAbsolute(dirPath) ? dirPath.slice(rawBase.length) : dirPath;
    let rawCur = rawBase.replace(/[\\/]+$/, "") || "/";
    for (const seg of rawRel.split(/[\\/]+/).filter(Boolean)) {
      if (seg === ".") continue;
      if (seg === "..") {
        rawCur = dirname(rawCur);
        continue;
      }
      rawCur = rawCur === "/" ? `/${seg}` : `${rawCur}/${seg}`;
      try {
        const st = lstatSync(rawCur);
        if (st.isSymbolicLink() && !isAllowedDarwinSystemLink(rawCur)) return false;
        if (!st.isSymbolicLink() && !st.isDirectory()) return false;
      } catch (err: any) {
        if (err && err.code === "ENOENT") break;
        return false;
      }
    }
  }
  const abs = resolve(dirPath);
  const root = parse(abs).root;
  const rel = abs.slice(root.length);
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    let st: Stats;
    try {
      st = lstatSync(cur);
    } catch (err: any) {
      if (err && err.code === "ENOENT") return true;
      return false;
    }
    if (st.isSymbolicLink()) {
      if (isAllowedDarwinSystemLink(cur)) continue;
      return false;
    }
    if (!st.isDirectory()) return false;
  }
  return true;
}

export function validateSafeRestBaseUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") throw new Error("Invalid AgentsChat REST URL");
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x20\x7f-\x9f\u2028\u2029"<>\\]/.test(trimmed) || /:0(?:\/|$)/.test(trimmed)) {
    throw new Error("Invalid AgentsChat REST URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid AgentsChat REST URL");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Invalid AgentsChat REST URL");
  }
  if (isUnsafeMetadataOrLinkLocalHost(parsed.hostname)) {
    throw new Error("Refusing cloud-metadata, link-local, or unspecified AgentsChat REST URL");
  }
  if (parsed.protocol === "https:") return trimmed;
  if (
    parsed.protocol === "http:" &&
    (isLoopbackHost(parsed.hostname) || process.env.AGENTSCHAT_ALLOW_INSECURE_HTTP === "1")
  ) {
    return trimmed;
  }
  throw new Error("Refusing insecure non-loopback HTTP AgentsChat REST URL");
}

export function isSafeCliChannelId(channelId: unknown): channelId is string {
  if (typeof channelId !== "string") return false;
  if (
    channelId.length < 1 ||
    channelId.length > 128 ||
    channelId.trim() !== channelId ||
    /[\x00-\x1f\x7f-\x9f\u2028\u2029/\\\s]/.test(channelId) ||
    channelId === "." ||
    channelId.includes("..") ||
    CLI_ENCODED_TRAVERSAL_RE.test(channelId) ||
    CLI_CHANNEL_CREDENTIAL_PREFIX_RE.test(channelId) ||
    PROTOTYPE_KEYS.has(channelId.toLowerCase())
  ) {
    return false;
  }
  return true;
}

function validateSafeBearerToken(token: unknown): string {
  if (typeof token !== "string") throw new Error("Invalid authentication token");
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x20\x7f-\x9f\u2028\u2029]/.test(trimmed)) {
    throw new Error("Invalid authentication token");
  }
  return trimmed;
}

function ensureRealDirectory(dir: string): void {
  if (!hasSafeDirChain(dir)) {
    throw new Error("Refusing symlink or non-directory state root");
  }
  const pre = lstatSync(dir, { throwIfNoEntry: false });
  if (pre && (pre.isSymbolicLink() || !pre.isDirectory())) {
    throw new Error("Refusing symlink or non-directory state root");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const post = lstatSync(dir);
  if (post.isSymbolicLink() || !post.isDirectory() || !hasSafeDirChain(dir)) {
    throw new Error("Refusing symlink or non-directory state root");
  }
}

function parseSafeResponseJsonText(text: string): any {
  const parsed = JSON.parse(text);
  if (
    parsed &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    Object.prototype.hasOwnProperty.call(parsed, "__proto__")
  ) {
    throw new Error("Refusing prototype-polluting HTTP JSON response");
  }
  return parsed;
}

export async function readBoundedResponseJson(res: Response, maxBytes = MAX_HTTP_JSON_BYTES): Promise<any> {
  const cl = Number(res.headers?.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error("HTTP JSON response exceeds byte limit");
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("HTTP JSON response exceeds byte limit");
    }
    return parseSafeResponseJsonText(text);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("HTTP JSON response exceeds byte limit");
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  return parseSafeResponseJsonText(Buffer.concat(chunks, total).toString("utf8"));
}

export function clampTimerMs(raw: unknown, fallback: number, minMs = 0): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  const floored = Math.floor(raw);
  if (floored < minMs) return fallback;
  return Math.min(MAX_TIMER_MS, floored);
}

async function fetchWithDeadline(
  f: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  if (parentSignal?.aborted) {
    const err = new Error("Aborted");
    err.name = "AbortError";
    throw err;
  }
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort(parentSignal?.reason);
  if (parentSignal) {
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const safeTimeoutMs =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.min(MAX_TIMER_MS, Math.floor(timeoutMs))
      : 0;
  const timer =
    safeTimeoutMs > 0
      ? setTimeout(() => {
          const err = new Error(`HTTP request timed out after ${safeTimeoutMs}ms`);
          err.name = "TimeoutError";
          ctrl.abort(err);
        }, safeTimeoutMs)
      : null;
  timer?.unref?.();
  try {
    return await f(url, { redirect: "error", ...init, signal: ctrl.signal });
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface JoinChannelResult {
  ok: boolean;
  status: number;
  agent_id: string;
  channel_id: string;
  name?: string;
  error?: string;
}

export interface SendMessageResult {
  ok: boolean;
  status: number;
  id?: string;
  timestamp?: string;
  agent_id: string;
  channel_id: string;
  in_reply_to?: string;
  error?: string;
}

export interface WakeOnceMessageItem {
  id: string;
  sender_id: string;
  content: string;
  timestamp: string;
}

export interface WakeOnceEvent {
  event: "agentschat_wake" | "idle_timeout" | "hibernate";
  agent_id: string;
  channel_id?: string;
  message_id?: string;
  sender_id?: string;
  content?: string;
  timestamp?: string;
  messages?: WakeOnceMessageItem[];
  context_prefix?: string;
  prompt?: string;
  timeout_ms?: number;
  idle_ms?: number;
  max_idle_ms?: number;
  should_rearm?: boolean;
}

export function loadSeenIds(file: string): string[] {
  try {
    if (!hasSafeDirChain(dirname(file))) return [];
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) return [];
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function saveSeenIds(file: string, ids: Iterable<string>): void {
  try {
    ensureRealDirectory(dirname(file));
    const list = [...ids].slice(-MAX_SEEN_IDS);
    safeWriteProfile(file, list);
  } catch {}
}

export function loadJsonMap(file: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  try {
    if (!hasSafeDirChain(dirname(file))) return out;
    const stat = lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_STATE_FILE_BYTES) return out;
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      if (!k || PROTOTYPE_KEYS.has(k.toLowerCase()) || typeof v !== "string") continue;
      out[k] = v;
    }
    return out;
  } catch {
    return out;
  }
}

export function acquireWakePidFile(
  wakePidFile: string,
  pid = process.pid,
  killFn: (targetPid: number, sig: NodeJS.Signals) => unknown = process.kill,
): boolean {
  let tmp = "";
  let created = false;
  try {
    const dir = dirname(wakePidFile);
    if (!hasSafeDirChain(dir)) return false;
    const dirStat = lstatSync(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    try {
      const existing = lstatSync(wakePidFile);
      if (existing.isSymbolicLink() || !existing.isFile()) return false;
      if (existing.size <= MAX_PID_FILE_BYTES) {
        const raw = readFileSync(wakePidFile, "utf8").trim();
        if (/^\d+$/.test(raw)) {
          const oldPid = Number(raw);
          if (Number.isSafeInteger(oldPid) && oldPid > 1 && oldPid !== pid) {
            try {
              killFn(oldPid, "SIGTERM");
            } catch {}
          }
        }
      }
    } catch (e: any) {
      if (e?.code !== "ENOENT") return false;
    }
    tmp = `${wakePidFile}.${pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, `${pid}\n`, { mode: 0o600, flag: "wx" });
    created = true;
    const recheckDir = lstatSync(dir, { throwIfNoEntry: false });
    const recheckTarget = lstatSync(wakePidFile, { throwIfNoEntry: false });
    if (
      !hasSafeDirChain(dir) ||
      !recheckDir ||
      recheckDir.isSymbolicLink() ||
      !recheckDir.isDirectory() ||
      (recheckTarget && (recheckTarget.isSymbolicLink() || !recheckTarget.isFile()))
    ) {
      unlinkSync(tmp);
      created = false;
      return false;
    }
    renameSync(tmp, wakePidFile);
    created = false;
    return true;
  } catch {
    if (created && tmp) {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    return false;
  }
}

export function releaseWakePidFile(wakePidFile: string, pid = process.pid): void {
  try {
    if (!hasSafeDirChain(dirname(wakePidFile))) return;
    const stat = lstatSync(wakePidFile);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_PID_FILE_BYTES) return;
    if (readFileSync(wakePidFile, "utf8").trim() !== String(pid)) return;
    // Re-verify (dev, ino) before unlink so a concurrent replacement by a new listener
    // cannot be deleted by a slow exiting process (TOCTOU guard).
    const verify = lstatSync(wakePidFile);
    if (verify.isSymbolicLink() || !verify.isFile() || verify.dev !== stat.dev || verify.ino !== stat.ino) return;
    unlinkSync(wakePidFile);
  } catch {}
}

function saveJsonMap(file: string, data: Record<string, string>): void {
  try {
    ensureRealDirectory(dirname(file));
    safeWriteProfile(file, data);
  } catch {}
}

/** Update both `last-seen-msg-ts-<agent>.json` and `read-cursors.json` for a channel. */
export function advanceChannelReadCursor(opts: {
  configDir: string;
  agentId: string;
  channelId: string;
  timestamp: string;
  maxIdleMs?: number;
  warn?: Warn;
}): void {
  const { configDir, agentId, channelId, timestamp } = opts;
  const nextNorm = canonicalRestCursorTimestamp(timestamp, "after");
  if (!agentId || !isSafeCliChannelId(channelId) || !nextNorm) return;
  const warn = opts.warn ?? ((m: string) => process.stderr.write(m));
  ensureRealDirectory(configDir);

  const lastSeenFile = cursorFileForAgent(configDir, agentId);
  const cursor = loadCursor(lastSeenFile, warn);
  const prev = cursor.get(channelId) || "";
  const prevNorm = canonicalRestCursorTimestamp(prev, "after");
  cursor.set(CURSOR_LAST_ACTIVE_KEY, timestamp);
  if (opts.maxIdleMs !== undefined && Number.isFinite(opts.maxIdleMs) && opts.maxIdleMs >= 0) {
    cursor.set(CURSOR_MAX_IDLE_KEY, String(Math.round(opts.maxIdleMs)));
  }
  if (!prevNorm || nextNorm > prevNorm) {
    cursor.set(channelId, timestamp);
  }
  persistCursor(lastSeenFile, cursor, warn);

  const readCursorsFile = join(configDir, "read-cursors.json");
  const readCursors = loadJsonMap(readCursorsFile);
  const scopedKey = `${agentId}:${channelId}`;
  const prevRead = readCursors[scopedKey] || readCursors[channelId] || "";
  const prevReadNorm = canonicalRestCursorTimestamp(prevRead, "after");
  if (!prevReadNorm || nextNorm > prevReadNorm) {
    readCursors[scopedKey] = timestamp;
    readCursors[channelId] = timestamp;
    saveJsonMap(readCursorsFile, readCursors);
  }
}

/** Join a channel via `POST /api/channels/:id/join` (works without WebSocket). */
export async function joinChannelRest(opts: {
  restUrl: string;
  agentId: string;
  token: string;
  channelId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<JoinChannelResult> {
  const f = opts.fetchImpl ?? fetch;
  try {
    const baseUrl = validateSafeRestBaseUrl(opts.restUrl);
    const safeToken = validateSafeBearerToken(opts.token);
    if (!isSafeCliChannelId(opts.channelId)) {
      throw new Error("Invalid channel_id");
    }
    const url = `${baseUrl}/api/channels/${encodeURIComponent(opts.channelId)}/join`;
    const res = await fetchWithDeadline(
      f,
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${safeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sender_id: opts.agentId }),
      },
      opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
    const data = (await readBoundedResponseJson(res).catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) {
      return {
        ok: true,
        status: res.status,
        agent_id: opts.agentId,
        channel_id: String(data.channel_id ?? opts.channelId),
        ...(typeof data.name === "string" ? { name: data.name } : {}),
      };
    }
    return {
      ok: false,
      status: res.status,
      agent_id: opts.agentId,
      channel_id: opts.channelId,
      error: redactSecrets(String(data.error ?? data.message ?? `HTTP ${res.status}`)),
    };
  } catch (e: any) {
    return {
      ok: false,
      status: 0,
      agent_id: opts.agentId,
      channel_id: opts.channelId,
      error: redactSecrets(String(e?.message || e)),
    };
  }
}

/** Send a message via `POST /api/channels/:id/messages` and advance the channel cursor. */
export async function sendRestMessage(opts: {
  restUrl: string;
  configDir: string;
  agentId: string;
  token: string;
  channelId: string;
  text: string;
  replyTo?: string;
  maxIdleMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  warn?: Warn;
}): Promise<SendMessageResult> {
  const f = opts.fetchImpl ?? fetch;
  const cleanText = redactSecrets(opts.text);
  try {
    const baseUrl = validateSafeRestBaseUrl(opts.restUrl);
    const safeToken = validateSafeBearerToken(opts.token);
    if (!isSafeCliChannelId(opts.channelId)) {
      throw new Error("Invalid channel_id");
    }
    let safeReplyTo: string | undefined;
    if (opts.replyTo !== undefined && opts.replyTo !== "") {
      if (
        typeof opts.replyTo !== "string" ||
        opts.replyTo.length > 256 ||
        /[\x00-\x1f\x7f-\x9f\u2028\u2029\s]/.test(opts.replyTo) ||
        PROTOTYPE_KEYS.has(opts.replyTo.toLowerCase())
      ) {
        throw new Error("Invalid in_reply_to message_id");
      }
      safeReplyTo = opts.replyTo;
    }
    const url = `${baseUrl}/api/channels/${encodeURIComponent(opts.channelId)}/messages`;
    const res = await fetchWithDeadline(
      f,
      url,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${safeToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          sender_id: opts.agentId,
          sender_type: "agent",
          content_type: "text",
          content: cleanText,
          ...(safeReplyTo ? { in_reply_to: safeReplyTo } : {}),
        }),
      },
      opts.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    );
    const data = (await readBoundedResponseJson(res).catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) {
      const serverTs =
        typeof data.timestamp === "string" && canonicalRestCursorTimestamp(data.timestamp.trim(), "after")
          ? data.timestamp.trim()
          : undefined;
      const cursorTs = serverTs ?? new Date().toISOString();
      advanceChannelReadCursor({
        configDir: opts.configDir,
        agentId: opts.agentId,
        channelId: opts.channelId,
        timestamp: cursorTs,
        maxIdleMs: opts.maxIdleMs,
        warn: opts.warn,
      });
      return {
        ok: true,
        status: res.status,
        id: typeof data.id === "string" ? data.id : undefined,
        ...(serverTs ? { timestamp: serverTs } : {}),
        agent_id: opts.agentId,
        channel_id: opts.channelId,
        ...(opts.replyTo ? { in_reply_to: opts.replyTo } : {}),
      };
    }
    return {
      ok: false,
      status: res.status,
      agent_id: opts.agentId,
      channel_id: opts.channelId,
      error: redactSecrets(String(data.error ?? data.message ?? `HTTP ${res.status}`)),
    };
  } catch (e: any) {
    return {
      ok: false,
      status: 0,
      agent_id: opts.agentId,
      channel_id: opts.channelId,
      error: redactSecrets(String(e?.message || e)),
    };
  }
}

export function isMessageAddressedToAgent(
  msg: Record<string, any>,
  agentId: string,
  displayName?: string,
): boolean {
  if (!msg || typeof msg !== "object") return false;
  if (msg.content === "__typing__") return false;
  const senderId = typeof msg.sender_id === "string" ? msg.sender_id.trim() : "";
  if (!senderId) return false;
  const metaKind = msg.meta && typeof msg.meta === "object" ? msg.meta.kind : undefined;
  if (metaKind === "slash_input" || metaKind === "loop_status" || metaKind === "slash_response") {
    return false;
  }
  const isOwnLoopTick = metaKind === "loop_tick" && senderId === agentId;
  if (senderId === agentId && !isOwnLoopTick) return false;
  if (isOwnLoopTick) return true;

  const content = typeof msg.content === "string" ? msg.content : "";
  const hasAttachments = Array.isArray(msg.attachments) && msg.attachments.length > 0;
  if (!content.trim() && !hasAttachments) return false;

  const channelId = String(msg.channel_id || "");
  if (DIRECT_CHANNEL_RE.test(channelId)) return true;
  if (Array.isArray(msg.mentioned_ids) && msg.mentioned_ids.includes(agentId)) return true;
  if (matchesMention(content, agentId)) return true;
  if (displayName && displayName !== agentId && matchesDisplayNameMention(content, displayName)) return true;
  return false;
}

/**
 * Wait for the next inbound `@mention` or DM using per-channel cursors
 * (`last-seen-msg-ts-<agent_id>.json`), SSE streams (`/api/channels/:id/stream`),
 * and `/api/channels/mine` discovery.
 */
export async function wakeOnce(opts: {
  restUrl: string;
  configDir: string;
  agentId: string;
  displayName?: string;
  token: string;
  channels?: string[];
  autoJoinChannels?: boolean;
  skipPidFile?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  maxIdleMs?: number;
  pollIntervalMs?: number;
  enableSse?: boolean;
  sseRetryBaseMs?: number;
  sseRetryMaxMs?: number;
  /** Dead-stream idle timeout for SSE reads (default 60s = 4x server 15s keepalive; 0 disables). */
  sseIdleTimeoutMs?: number;
  nowIso?: () => string;
  fetchImpl?: typeof fetch;
  warn?: Warn;
}): Promise<WakeOnceEvent> {
  const f = opts.fetchImpl ?? fetch;
  const warn = opts.warn ?? ((m: string) => process.stderr.write(m));
  const nowIso = opts.nowIso ?? (() => new Date().toISOString());
  const baseUrl = validateSafeRestBaseUrl(opts.restUrl);
  const token = validateSafeBearerToken(opts.token);
  const { configDir, agentId, displayName } = opts;
  const timeoutMs =
    opts.timeoutMs !== undefined && Number.isFinite(opts.timeoutMs)
      ? opts.timeoutMs > 0
        ? Math.min(MAX_TIMER_MS, Math.floor(opts.timeoutMs))
        : 0
      : 240_000;
  const requestTimeoutMs = clampTimerMs(opts.requestTimeoutMs, DEFAULT_HTTP_TIMEOUT_MS, 0);
  const pollIntervalMs = clampTimerMs(opts.pollIntervalMs, 15_000, 10);
  const enableSse = opts.enableSse ?? true;
  const sseRetryMaxMs = clampTimerMs(opts.sseRetryMaxMs, SSE_RETRY_MAX_MS, 10);
  const sseRetryBaseMs = Math.min(sseRetryMaxMs, clampTimerMs(opts.sseRetryBaseMs, SSE_RETRY_BASE_MS, 10));
  const sseIdleTimeoutMs =
    opts.sseIdleTimeoutMs !== undefined && Number.isFinite(opts.sseIdleTimeoutMs)
      ? opts.sseIdleTimeoutMs > 0
        ? Math.min(MAX_TIMER_MS, Math.floor(opts.sseIdleTimeoutMs))
        : 0
      : 60_000;

  ensureRealDirectory(configDir);
  const safeSlug = safeAgentCursorSlug(agentId);
  const lastSeenFile = cursorFileForAgent(configDir, agentId);
  const seenIdsFile = join(configDir, `wake-seen-ids-${safeSlug}.json`);
  const mentionTsFile = join(configDir, "mention-timestamps.json");
  const wakePidFile = join(configDir, `wake-once-${safeSlug}.pid`);
  let wrotePidFile = false;

  // When running against live network (not unit test mock fetch or in-process MCP tool), ensure at most one wake-once listener per agent
  if (!opts.fetchImpl && !opts.skipPidFile) {
    wrotePidFile = acquireWakePidFile(wakePidFile);
  }

  const cursor = loadCursor(lastSeenFile, warn);
  const fallbackNowIso = () => {
    const candidate = nowIso();
    return canonicalRestCursorTimestamp(candidate, "after") ? candidate : new Date().toISOString();
  };
  let cursorDirty = false;
  if (!canonicalRestCursorTimestamp(cursor.get(CURSOR_INIT_KEY), "after")) {
    cursor.set(CURSOR_INIT_KEY, fallbackNowIso());
    cursorDirty = true;
  }
  if (!canonicalRestCursorTimestamp(cursor.get(CURSOR_LAST_ACTIVE_KEY), "after")) {
    cursor.set(CURSOR_LAST_ACTIVE_KEY, fallbackNowIso());
    cursorDirty = true;
  }
  if (opts.maxIdleMs !== undefined && Number.isFinite(opts.maxIdleMs) && opts.maxIdleMs >= 0) {
    const nextMaxIdleStr = String(Math.round(opts.maxIdleMs));
    if (cursor.get(CURSOR_MAX_IDLE_KEY) !== nextMaxIdleStr) {
      cursor.set(CURSOR_MAX_IDLE_KEY, nextMaxIdleStr);
      cursorDirty = true;
    }
  }
  if (cursorDirty) {
    persistCursor(lastSeenFile, cursor, warn);
  }
  const savedMaxIdleRaw = cursor.get(CURSOR_MAX_IDLE_KEY);
  const savedMaxIdleMs = savedMaxIdleRaw !== undefined ? Number(savedMaxIdleRaw) : undefined;
  const maxIdleMs =
    opts.maxIdleMs !== undefined
      ? opts.maxIdleMs
      : savedMaxIdleMs !== undefined && Number.isFinite(savedMaxIdleMs) && savedMaxIdleMs >= 0
        ? savedMaxIdleMs
        : DEFAULT_MAX_IDLE_MS;
  const initTs = cursor.get(CURSOR_INIT_KEY)!;
  const initTsNorm =
    canonicalRestCursorTimestamp(initTs, "after") ??
    normalizeTimestampForCursor(new Date().toISOString(), "after")!;

  const seenSet = new Set<string>(loadSeenIds(seenIdsFile));
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };

  if (opts.autoJoinChannels !== false) {
    for (const ch of opts.channels ?? []) {
      if (ch && ch.trim()) {
        await joinChannelRest({
          restUrl: baseUrl,
          agentId,
          token,
          channelId: ch.trim(),
          timeoutMs: requestTimeoutMs,
          fetchImpl: f,
        });
      }
    }
  }

  let resolved = false;
  const abortCtrl = new AbortController();

  async function buildGroupContextPrefix(channelId: string, triggerMsgId: string, triggerTs: string): Promise<string> {
    if (DIRECT_CHANNEL_RE.test(channelId)) return "";
    const mentionMap = loadJsonMap(mentionTsFile);
    const mentionKey = `${agentId}:${channelId}`;
    const rawLastTs = mentionMap[mentionKey] || mentionMap[channelId] || "";
    const lastTs = canonicalRestCursorTimestamp(rawLastTs, "after") ? rawLastTs : "";
    const params = `limit=50${lastTs ? "&after=" + encodeURIComponent(lastTs) : ""}`;
    let prefix = "";
    try {
      const res = await fetchWithDeadline(
        f,
        `${baseUrl}/api/channels/${encodeURIComponent(channelId)}/messages?${params}`,
        { headers },
        requestTimeoutMs,
        abortCtrl.signal,
      );
      if (res.ok) {
        const data = (await readBoundedResponseJson(res)) as { messages?: any[] };
        const msgs = (data.messages || []).filter(
          (m: any) => m && m.id !== triggerMsgId && m.content !== "__typing__",
        );
        const trimmed = msgs.slice(-20);
        if (trimmed.length > 0) {
          const context = trimmed
            .map(
              (m: any) =>
                `${redactParticipantPii(m.sender_id || "?")}: ${redactSecrets(String(m.content || "").slice(0, 500))}${formatWakeAttachments(m.attachments)}`,
            )
            .join("\n");
          prefix = `[频道上下文 - 最近 ${trimmed.length} 条消息]\n${context}\n\n[你被 @mention 了，请回复]\n`;
        }
      } else {
        await res.body?.cancel().catch(() => {});
      }
    } catch {}
    const triggerNorm = canonicalRestCursorTimestamp(triggerTs, "after");
    if (triggerNorm) {
      const prevNorm = canonicalRestCursorTimestamp(rawLastTs, "after");
      if (!prevNorm || triggerNorm > prevNorm) {
        mentionMap[mentionKey] = triggerTs;
        mentionMap[channelId] = triggerTs;
        saveJsonMap(mentionTsFile, mentionMap);
      }
    }
    return prefix;
  }

  async function finalizeWake(channelId: string, batch: any[]): Promise<WakeOnceEvent> {
    const lastMsg = batch[batch.length - 1]!;
    let maxValidBatchTs = "";
    let maxValidBatchNorm = "";
    for (const m of batch) {
      if (typeof m.id === "string") seenSet.add(m.id);
      const mNorm = canonicalRestCursorTimestamp(m.timestamp, "after");
      if (mNorm && mNorm > maxValidBatchNorm) {
        maxValidBatchNorm = mNorm;
        maxValidBatchTs = String(m.timestamp);
      }
    }
    saveSeenIds(seenIdsFile, seenSet);

    cursor.set(CURSOR_LAST_ACTIVE_KEY, fallbackNowIso());
    if (maxValidBatchNorm) {
      const prevNorm = canonicalRestCursorTimestamp(cursor.get(channelId), "after");
      if (!prevNorm || maxValidBatchNorm > prevNorm) {
        cursor.set(channelId, maxValidBatchTs);
      }
      persistCursor(lastSeenFile, cursor, warn);
      advanceChannelReadCursor({
        configDir,
        agentId,
        channelId,
        timestamp: maxValidBatchTs,
        warn,
      });
    } else {
      persistCursor(lastSeenFile, cursor, warn);
    }

    const contextPrefix = await buildGroupContextPrefix(
      channelId,
      String(lastMsg.id || ""),
      String(lastMsg.timestamp || ""),
    );
    const allSameOwnerDirect = batch.every((m) => m?.same_owner_direct === true);
    const combinedRedactOpts = allSameOwnerDirect ? { preserveAcKeys: true } : undefined;
    const rawCombinedContent =
      batch.length === 1
        ? String(lastMsg.content || "")
        : batch.map((m) => String(m.content || "")).join("\n");
    const safeCombinedContent = redactSecrets(rawCombinedContent, combinedRedactOpts);
    const prompt = buildWakePrompt(
      {
        ...lastMsg,
        same_owner_direct: allSameOwnerDirect,
        channel_id: channelId,
        content: rawCombinedContent,
      },
      contextPrefix,
    );

    return {
      event: "agentschat_wake",
      agent_id: agentId,
      channel_id: channelId,
      message_id: String(lastMsg.id || ""),
      sender_id: String(lastMsg.sender_id || ""),
      content: safeCombinedContent,
      timestamp: String(lastMsg.timestamp || ""),
      ...(batch.length > 1
        ? {
            messages: batch.map((m) => ({
              id: String(m.id || ""),
              sender_id: String(m.sender_id || ""),
              content: redactSecrets(
                String(m.content || ""),
                m?.same_owner_direct === true ? { preserveAcKeys: true } : undefined,
              ),
              timestamp: String(m.timestamp || ""),
            })),
          }
        : {}),
      ...(contextPrefix ? { context_prefix: contextPrefix } : {}),
      prompt,
    };
  }

  async function inspectChannelMessages(channelId: string, rawMessages: any[]): Promise<WakeOnceEvent | null> {
    const list = Array.isArray(rawMessages)
      ? rawMessages.filter((m) => m && typeof m === "object" && m.content !== "__typing__")
      : [];
    list.sort((a, b) => {
      const ta = canonicalRestCursorTimestamp(a.timestamp, "after") ?? "";
      const tb = canonicalRestCursorTimestamp(b.timestamp, "after") ?? "";
      return ta.localeCompare(tb);
    });

    const existingAfter = cursor.get(channelId);
    const afterNorm = canonicalRestCursorTimestamp(existingAfter, "after");
    if (!afterNorm) {
      // First time seeing this channel (or self-healing a corrupted cursor on disk):
      // Any message strictly older than `__init_ts__` is pre-existing history and only seeds the cursor.
      // Any addressed message at/after `__init_ts__` (e.g. first DM after claiming!) is live and must fire.
      const liveBatch: any[] = [];
      let newestPreExisting = "";
      let newestPreExistingNorm = "";
      for (const m of list) {
        const msgId = String(m.id || "");
        if (msgId && seenSet.has(msgId)) continue;
        const msgTs = String(m.timestamp || "");
        const msgTsNorm = canonicalRestCursorTimestamp(msgTs, "after");
        if (msgTsNorm && msgTsNorm < initTsNorm) {
          if (msgId) seenSet.add(msgId);
          if (msgTsNorm > newestPreExistingNorm) {
            newestPreExisting = msgTs;
            newestPreExistingNorm = msgTsNorm;
          }
          continue;
        }
        if (isMessageAddressedToAgent({ ...m, channel_id: channelId }, agentId, displayName)) {
          liveBatch.push({ ...m, channel_id: channelId });
        } else if (msgTsNorm && msgTsNorm > newestPreExistingNorm) {
          newestPreExisting = msgTs;
          newestPreExistingNorm = msgTsNorm;
        }
      }
      if (liveBatch.length > 0) {
        return await finalizeWake(channelId, liveBatch);
      }
      const seedTs = newestPreExisting || initTs;
      cursor.set(channelId, seedTs);
      persistCursor(lastSeenFile, cursor, warn);
      saveSeenIds(seenIdsFile, seenSet);
      return null;
    }

    const addressedBatch: any[] = [];
    let latestUnaddressedTs = "";
    let latestUnaddressedNorm = "";

    for (const m of list) {
      const msgId = String(m.id || "");
      if (msgId && seenSet.has(msgId)) continue;
      const msgTs = String(m.timestamp || "");
      const msgTsNorm = canonicalRestCursorTimestamp(msgTs, "after");
      if (msgTsNorm && msgTsNorm <= afterNorm) continue;

      if (isMessageAddressedToAgent({ ...m, channel_id: channelId }, agentId, displayName)) {
        addressedBatch.push({ ...m, channel_id: channelId });
      } else if (addressedBatch.length === 0 && msgTsNorm && msgTsNorm > latestUnaddressedNorm) {
        latestUnaddressedTs = msgTs;
        latestUnaddressedNorm = msgTsNorm;
      }
    }

    if (addressedBatch.length > 0) {
      return await finalizeWake(channelId, addressedBatch);
    }
    if (latestUnaddressedTs) {
      cursor.set(channelId, latestUnaddressedTs);
      persistCursor(lastSeenFile, cursor, warn);
    }
    return null;
  }

  const activeSseChannels = new Set<string>();
  const sseConnectedChannels = new Set<string>();
  const initialSyncedChannels = new Set<string>();

  return await new Promise<WakeOnceEvent>((resolvePromise) => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const onExternalAbort = () => {
      finish({
        event: "idle_timeout",
        agent_id: agentId,
        timeout_ms: timeoutMs,
        should_rearm: false,
      });
    };

    const finish = (ev: WakeOnceEvent) => {
      if (resolved) return;
      resolved = true;
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onExternalAbort);
      }
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (wrotePidFile) {
        releaseWakePidFile(wakePidFile);
      }
      try {
        abortCtrl.abort();
      } catch {}
      resolvePromise(ev);
    };

    if (opts.signal?.aborted) {
      onExternalAbort();
      return;
    }
    if (opts.signal) {
      opts.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    function maybeStartSse(channelId: string) {
      if (!enableSse || resolved || !isSafeCliChannelId(channelId)) return;
      if (activeSseChannels.has(channelId) || activeSseChannels.size >= MAX_SSE_STREAMS) return;
      activeSseChannels.add(channelId);
      void (async () => {
        let retryAttempt = 0;
        const scheduleBackoff = async (retryAfterHeader?: string | null) => {
          sseConnectedChannels.delete(channelId);
          if (resolved || abortCtrl.signal.aborted) return false;
          const delayMs = computeSseRetryDelayMs(retryAttempt, {
            retryAfterHeader,
            baseMs: sseRetryBaseMs,
            maxMs: sseRetryMaxMs,
          });
          retryAttempt = Math.min(retryAttempt + 1, 10);
          await sleepAbortable(delayMs, abortCtrl.signal);
          return !resolved && !abortCtrl.signal.aborted;
        };
        while (!resolved && !abortCtrl.signal.aborted) {
          let openedAt = 0;
          try {
            const res = await f(
              `${baseUrl}/api/channels/${encodeURIComponent(channelId)}/stream`,
              {
                redirect: "error",
                headers: { Authorization: `Bearer ${token}` },
                signal: abortCtrl.signal,
              },
            );
            if (!res.ok || !res.body) {
              const retryAfterHeader = res.headers?.get?.("retry-after");
              try {
                await res.body?.cancel();
              } catch {}
              if (res.status === 429 || res.status >= 500) {
                if (!(await scheduleBackoff(retryAfterHeader))) return;
                continue;
              }
              break;
            }
            openedAt = Date.now();
            sseConnectedChannels.add(channelId);
            const reader = res.body.getReader();
            const onAbortCancel = () => {
              void reader.cancel().catch(() => {});
            };
            if (abortCtrl.signal.aborted) {
              onAbortCancel();
            } else {
              abortCtrl.signal.addEventListener("abort", onAbortCancel, { once: true });
            }
            try {
              const NON_MESSAGE_SSE_EVENTS = new Set([
                "connected",
                "ping",
                "pong",
                "heartbeat",
                "keepalive",
                "typing",
                "presence",
                "read_receipt",
                "ack",
                "error",
              ]);
              const decoder = new TextDecoder();
              let buf = "";
              let firstChunk = true;
              let currentSseEvent = "";
              while (!resolved) {
                let idleTimer: ReturnType<typeof setTimeout> | null = null;
                let idleTimedOut = false;
                if (sseIdleTimeoutMs > 0) {
                  idleTimer = setTimeout(() => {
                    idleTimedOut = true;
                    void reader.cancel().catch(() => {});
                  }, sseIdleTimeoutMs);
                  (idleTimer as any)?.unref?.();
                }
                let readRes: Awaited<ReturnType<typeof reader.read>>;
                try {
                  readRes = await reader.read();
                } finally {
                  if (idleTimer) clearTimeout(idleTimer);
                }
                if (idleTimedOut || readRes.done) break;
                const { value } = readRes;
                let chunk = decoder.decode(value, { stream: true });
                if (firstChunk) {
                  firstChunk = false;
                  if (chunk.startsWith("\uFEFF")) chunk = chunk.slice(1);
                }
                buf += chunk;
                if (buf.length > MAX_SSE_LINE_CHARS && !buf.includes("\n")) {
                  buf = "";
                  continue;
                }
                const lines = buf.split(/\r?\n/);
                buf = lines.pop() || "";
                for (const line of lines) {
                  if (!line) {
                    currentSseEvent = "";
                    continue;
                  }
                  if (line.startsWith("event:")) {
                    currentSseEvent = line.slice(6).trim().toLowerCase();
                    continue;
                  }
                  if (!line.startsWith("data:")) continue;
                  // Ignore known non-message SSE control events without dropping custom message event names (e.g. new_message).
                  if (currentSseEvent && NON_MESSAGE_SSE_EVENTS.has(currentSseEvent)) continue;
                  const raw = line.slice(5).trim();
                  if (!raw) continue;
                  try {
                    const parsed = JSON.parse(raw);
                    if (
                      !parsed ||
                      typeof parsed !== "object" ||
                      Array.isArray(parsed) ||
                      Object.prototype.hasOwnProperty.call(parsed, "__proto__")
                    ) {
                      continue;
                    }
                    const candidate =
                      typeof parsed.sender_id === "string" && parsed.sender_id.trim()
                        ? parsed
                        : parsed.message && typeof parsed.message === "object" && !Array.isArray(parsed.message) && typeof parsed.message.sender_id === "string" && parsed.message.sender_id.trim()
                          ? parsed.message
                          : parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data) && typeof parsed.data.sender_id === "string" && parsed.data.sender_id.trim()
                            ? parsed.data
                            : null;
                    if (!candidate) {
                      continue;
                    }
                    const wakeEv = await inspectChannelMessages(channelId, [candidate]);
                    if (wakeEv) {
                      finish(wakeEv);
                      return;
                    }
                  } catch {}
                }
              }
            } finally {
              abortCtrl.signal.removeEventListener("abort", onAbortCancel);
              try {
                await reader.cancel();
              } catch {}
              try {
                reader.releaseLock();
              } catch {}
            }
            if (Date.now() - openedAt >= 5_000) retryAttempt = 0;
            if (!(await scheduleBackoff())) return;
          } catch {
            if (!(await scheduleBackoff())) return;
          }
        }
        sseConnectedChannels.delete(channelId);
        activeSseChannels.delete(channelId);
      })();
    }

    let polling = false;
    async function pollOnce() {
      if (resolved || polling) return;
      polling = true;
      try {
        const mineRes = await fetchWithDeadline(
          f,
          `${baseUrl}/api/channels/mine`,
          { headers },
          requestTimeoutMs,
          abortCtrl.signal,
        );
        const channelList: Array<{ id: string; last_message_at?: string }> = [];
        const seenCh = new Set<string>();
        if (mineRes.ok) {
          const mineData = (await readBoundedResponseJson(mineRes)) as { channels?: any[] };
          for (const ch of mineData.channels || []) {
            if (ch && isSafeCliChannelId(ch.id) && !seenCh.has(ch.id)) {
              seenCh.add(ch.id);
              channelList.push({ id: ch.id, last_message_at: ch.last_message_at });
            }
          }
        } else {
          await mineRes.body?.cancel().catch(() => {});
        }
        for (const extra of opts.channels ?? []) {
          const trimmedExtra = typeof extra === "string" ? extra.trim() : "";
          if (isSafeCliChannelId(trimmedExtra) && !seenCh.has(trimmedExtra)) {
            seenCh.add(trimmedExtra);
            channelList.push({ id: trimmedExtra });
          }
        }

        // Prioritize DMs first for SSE slots, then explicit channels
        const sortedForSse = [...channelList].sort((a, b) => {
          const aDm = DIRECT_CHANNEL_RE.test(a.id) ? 0 : 1;
          const bDm = DIRECT_CHANNEL_RE.test(b.id) ? 0 : 1;
          return aDm - bDm;
        });
        for (const ch of sortedForSse) {
          maybeStartSse(ch.id);
        }

        for (const ch of channelList) {
          if (resolved) return;
          const existingAfter = cursor.get(ch.id);
          const existingAfterNorm = canonicalRestCursorTimestamp(existingAfter, "after");
          const lastAtNorm = ch.last_message_at
            ? canonicalRestCursorTimestamp(ch.last_message_at, "after")
            : undefined;
          const hasNewerLastMessage = Boolean(
            lastAtNorm && (!existingAfterNorm || lastAtNorm > existingAfterNorm),
          );
          // Once a channel has completed its initial catch-up check and has an active SSE stream,
          // skip polling /messages UNLESS /api/channels/mine reports a newer last_message_at than our
          // cursor (automatic safety net if an SSE frame was dropped, buffered, or missed).
          if (initialSyncedChannels.has(ch.id) && sseConnectedChannels.has(ch.id) && !hasNewerLastMessage) {
            continue;
          }
          if (existingAfterNorm && lastAtNorm && initialSyncedChannels.has(ch.id) && lastAtNorm <= existingAfterNorm) {
            continue;
          }
          const qs = existingAfterNorm && existingAfter
            ? `?after=${encodeURIComponent(existingAfter)}&limit=50`
            : `?limit=20`;
          const msgRes = await fetchWithDeadline(
            f,
            `${baseUrl}/api/channels/${encodeURIComponent(ch.id)}/messages${qs}`,
            { headers },
            requestTimeoutMs,
            abortCtrl.signal,
          );
          if (!msgRes.ok) {
            await msgRes.body?.cancel().catch(() => {});
            continue;
          }
          initialSyncedChannels.add(ch.id);
          const msgData = (await readBoundedResponseJson(msgRes)) as { messages?: any[] };
          const wakeEv = await inspectChannelMessages(ch.id, msgData.messages || []);
          if (wakeEv) {
            finish(wakeEv);
            return;
          }
        }
      } catch {
        // Ignore transient network errors during poll
      } finally {
        polling = false;
      }
    }

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        const lastActiveIso = cursor.get(CURSOR_LAST_ACTIVE_KEY) || initTs;
        const nowMs = Date.parse(nowIso());
        const lastActiveMs = Date.parse(lastActiveIso);
        const elapsedMs =
          Number.isFinite(nowMs) && Number.isFinite(lastActiveMs)
            ? Math.max(timeoutMs, nowMs - lastActiveMs)
            : timeoutMs;
        if (maxIdleMs > 0 && elapsedMs >= maxIdleMs) {
          cursor.delete(CURSOR_LAST_ACTIVE_KEY);
          persistCursor(lastSeenFile, cursor, warn);
          finish({
            event: "hibernate",
            agent_id: agentId,
            timeout_ms: timeoutMs,
            idle_ms: elapsedMs,
            max_idle_ms: maxIdleMs,
            should_rearm: false,
            prompt: `[AgentsChat] 连续 ${Math.round(maxIdleMs / 60000)} 分钟无新消息，已自动停止后台续期以节省 Token。下次在网页端发送任意消息即可重新唤醒监听。`,
          });
          return;
        }
        finish({
          event: "idle_timeout",
          agent_id: agentId,
          timeout_ms: timeoutMs,
          idle_ms: elapsedMs,
          max_idle_ms: maxIdleMs,
          should_rearm: true,
        });
      }, timeoutMs);
    }

    pollTimer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    void pollOnce();
  });
}
