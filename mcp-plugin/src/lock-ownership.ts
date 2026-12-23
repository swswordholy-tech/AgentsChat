/**
 * Process-identity lock ownership & TOCTOU-safe lock file primitives.
 *
 * Absorbs Orca's daemon endpoint/guard ownership invariants:
 * 1. Never collapse "can't tell" (`EPERM` / sandbox / unreadable procfs) into "dead".
 * 2. A signal-live PID is not proof of lock ownership: verify OS start-time / Linux
 *    `(startTicks, bootId)` incarnation metadata so OS PID reuse never deadlocks locks.
 * 3. Single-FD `O_NOFOLLOW` lock reads + `(dev, ino, lockNonce/mtimeMs)` verification
 *    before `unlinkSync` + unique `.p.<pid>.<nonce>.tmp` staging prevent TOCTOU races.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { endianness } from "node:os";
import { join } from "node:path";

export const START_TIME_TOLERANCE_MS = 10_000;
export const PROCESS_HINT_MAX_CHARS = 64;

export type LockHolderLiveness = "exited" | "live" | "unverifiable";

export interface ProcessIdentitySnapshot {
  startedAtMs: number | null;
  linuxStartTicks?: string | null;
  bootId?: string | null;
  processHint?: string | null;
}

export interface AgentLockRecordLike {
  pid: number;
  agentId: string;
  updatedAt: string;
  lockNonce?: string;
  startedAtMs?: number | null;
  linuxStartTicks?: string | null;
  bootId?: string | null;
  processHint?: string | null;
}

export interface LockStatIdentity {
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
}

export type LockReadSnapshot<T extends AgentLockRecordLike = AgentLockRecordLike> =
  | { kind: "missing" }
  | { kind: "symlink" }
  | { kind: "corrupt"; stat: LockStatIdentity }
  | { kind: "ok"; stat: LockStatIdentity; record: T };

export interface ProcessInspectionDeps {
  killFn?: (pid: number, sig: 0) => void;
  readTextSync?: (path: string) => string | null;
  readBufferSync?: (path: string) => Buffer | null;
  runPsSync?: (pid: number) => string | null;
  platform?: NodeJS.Platform;
  nowMs?: () => number;
  linuxClkTck?: number | null;
}

const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/g;
const PS_LSTART_COMM_RE = /^([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;
const AT_NULL = 0;
const AT_CLKTCK = 17;

let cachedLinuxTicksPerSecond: number | null | undefined;
let cachedSelfSnapshot: { pid: number; snapshot: ProcessIdentitySnapshot } | null = null;

function defaultReadTextSync(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function defaultReadBufferSync(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

function defaultRunPsSync(pid: number): string | null {
  try {
    const res = spawnSync("ps", ["-p", String(pid), "-o", "lstart=,comm="], {
      encoding: "utf8",
      timeout: 500,
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
      return null;
    }
    return res.stdout;
  } catch {
    return null;
  }
}

function defaultKillFn(pid: number, sig: 0): void {
  process.kill(pid, sig);
}

/**
 * Extract a safe executable basename for diagnostics (`processHint`).
 * Never keeps directory paths, CLI flags/argv, URLs, or control characters.
 */
export function sanitizeProcessHint(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let cleaned = raw.replace(CONTROL_CHAR_GLOBAL_RE, "").trim();
  if (!cleaned) return null;
  // Strip any accidental CLI flags or URLs BEFORE taking basename, since flags/URLs often contain '/'.
  cleaned = cleaned.replace(/\s+(?:--?[A-Za-z0-9]|https?:\/\/).*$/i, "").trim().replace(/[\\/]+$/, "");
  if (!cleaned) return null;
  const lastSep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = lastSep >= 0 ? cleaned.slice(lastSep + 1).trim() : cleaned;
  if (!base) return null;
  return base.slice(0, PROCESS_HINT_MAX_CHARS);
}

/**
 * Parse `/proc/<pid>/stat` safely even when `comm` contains spaces or nested parentheses,
 * e.g. `1234 (Web Content (foo)) S ...`.
 * Field 22 (`starttime`) is index 19 after the final `)`.
 */
export function parseLinuxProcStat(
  stat: string,
): { startTicks: string; startTicksNum: number; comm: string | null } | null {
  if (typeof stat !== "string" || !stat) return null;
  const openParen = stat.indexOf("(");
  const closeParen = stat.lastIndexOf(")");
  if (openParen === -1 || closeParen <= openParen) return null;
  const commRaw = stat.slice(openParen + 1, closeParen);
  const afterComm = stat.slice(closeParen + 1).trimStart();
  if (!afterComm) return null;
  const fields = afterComm.split(/\s+/);
  const rawTicks = fields[19];
  if (!rawTicks || !/^\d+$/.test(rawTicks)) return null;
  const startTicksNum = Number(rawTicks);
  if (!Number.isSafeInteger(startTicksNum) || startTicksNum < 0) return null;
  return {
    startTicks: rawTicks,
    startTicksNum,
    comm: sanitizeProcessHint(commRaw),
  };
}

export function parseLinuxBootTimeSeconds(procStat: string): number | null {
  if (typeof procStat !== "string" || !procStat) return null;
  for (const line of procStat.split(/\r?\n/)) {
    if (!line.startsWith("btime ")) continue;
    const val = Number(line.slice(6).trim().split(/\s+/)[0]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return null;
}

export function parseLinuxAuxvClkTck(
  auxv: Buffer,
  options?: { wordSize?: 4 | 8; littleEndian?: boolean },
): number | null {
  if (!Buffer.isBuffer(auxv) || auxv.length === 0) return null;
  const wordSize =
    options?.wordSize ?? (process.arch.includes("64") || process.arch === "s390x" ? 8 : 4);
  const littleEndian = options?.littleEndian ?? endianness() === "LE";
  const pairBytes = wordSize * 2;
  const readWord = (offset: number): number => {
    if (wordSize === 8) {
      return Number(littleEndian ? auxv.readBigUInt64LE(offset) : auxv.readBigUInt64BE(offset));
    }
    return littleEndian ? auxv.readUInt32LE(offset) : auxv.readUInt32BE(offset);
  };
  for (let offset = 0; offset + pairBytes <= auxv.length; offset += pairBytes) {
    const type = readWord(offset);
    const value = readWord(offset + wordSize);
    if (type === AT_NULL) break;
    if (type === AT_CLKTCK) {
      return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
  }
  return null;
}

function getLinuxClkTck(deps?: ProcessInspectionDeps): number | null {
  if (deps?.linuxClkTck !== undefined) return deps.linuxClkTck;
  if (!deps && cachedLinuxTicksPerSecond !== undefined) {
    return cachedLinuxTicksPerSecond;
  }
  const readBuf = deps?.readBufferSync ?? defaultReadBufferSync;
  const raw = readBuf("/proc/self/auxv");
  const parsed = raw ? parseLinuxAuxvClkTck(raw) : null;
  if (!deps) cachedLinuxTicksPerSecond = parsed;
  return parsed;
}

/**
 * Parse `LC_ALL=C TZ=UTC ps -p <pid> -o lstart=,comm=`.
 * BSD/macOS `lstart` emits a 24-char timestamp WITHOUT a `"UTC"` suffix
 * (e.g. `"Wed Dec 23 17:16:06 2026     bun"`), so `" UTC"` is appended before `Date.parse(...)`.
 */
export function parsePsLstartAndComm(
  stdout: string,
): { startedAtMs: number; processHint: string | null } | null {
  if (typeof stdout !== "string" || !stdout) return null;
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trimStart())
    .find((line) => line.length > 0);
  if (!firstLine) return null;
  const match = firstLine.match(PS_LSTART_COMM_RE);
  if (!match) return null;
  const lstartRaw = match[1]!;
  const startedAtMs = Date.parse(`${lstartRaw} UTC`);
  if (!Number.isFinite(startedAtMs) || startedAtMs <= 0) return null;
  const processHint = match[2] ? sanitizeProcessHint(match[2]) : null;
  return { startedAtMs, processHint };
}

function readLinuxBootId(readTextSync: (path: string) => string | null): string | null {
  const raw = readTextSync("/proc/sys/kernel/random/boot_id");
  const trimmed = raw?.trim() ?? "";
  return trimmed ? trimmed : null;
}

function inspectLinuxProcessSnapshot(
  pid: number,
  deps?: ProcessInspectionDeps,
): { snapshot: ProcessIdentitySnapshot; readable: boolean } {
  const readText = deps?.readTextSync ?? defaultReadTextSync;
  const statText = readText(`/proc/${pid}/stat`);
  const parsedStat = statText ? parseLinuxProcStat(statText) : null;
  const bootId = readLinuxBootId(readText);
  const commText = readText(`/proc/${pid}/comm`);
  const processHint = sanitizeProcessHint(commText) ?? parsedStat?.comm ?? null;

  let startedAtMs: number | null = null;
  if (parsedStat) {
    const procStat = readText("/proc/stat");
    const btimeSec = procStat ? parseLinuxBootTimeSeconds(procStat) : null;
    const clkTck = getLinuxClkTck(deps);
    if (btimeSec !== null && clkTck !== null) {
      startedAtMs = Math.round(btimeSec * 1000 + (parsedStat.startTicksNum / clkTck) * 1000);
    }
  }

  const readable = Boolean(parsedStat || startedAtMs !== null);
  return {
    readable,
    snapshot: {
      startedAtMs,
      linuxStartTicks: parsedStat?.startTicks ?? null,
      bootId,
      processHint,
    },
  };
}

function getSelfProcessSnapshot(deps?: ProcessInspectionDeps): ProcessIdentitySnapshot {
  if (!deps && cachedSelfSnapshot && cachedSelfSnapshot.pid === process.pid) {
    return cachedSelfSnapshot.snapshot;
  }
  const platform = deps?.platform ?? process.platform;
  const nowMs = deps?.nowMs ?? Date.now;
  const readText = deps?.readTextSync ?? defaultReadTextSync;

  let snapshot: ProcessIdentitySnapshot;
  if (platform === "linux") {
    const linux = inspectLinuxProcessSnapshot(process.pid, deps);
    const procSelfHint = linux.snapshot.processHint ?? sanitizeProcessHint(process.execPath);
    const fallbackStartedAtMs =
      linux.snapshot.startedAtMs ?? Math.round(nowMs() - process.uptime() * 1000);
    snapshot = {
      startedAtMs: Number.isFinite(fallbackStartedAtMs) && fallbackStartedAtMs > 0 ? fallbackStartedAtMs : null,
      linuxStartTicks: linux.snapshot.linuxStartTicks ?? null,
      bootId: linux.snapshot.bootId ?? readLinuxBootId(readText),
      processHint: procSelfHint,
    };
  } else {
    const approxStartedAtMs = Math.round(nowMs() - process.uptime() * 1000);
    snapshot = {
      startedAtMs: Number.isFinite(approxStartedAtMs) && approxStartedAtMs > 0 ? approxStartedAtMs : null,
      linuxStartTicks: null,
      bootId: null,
      processHint: sanitizeProcessHint(process.execPath),
    };
  }

  if (!deps) {
    cachedSelfSnapshot = { pid: process.pid, snapshot };
  }
  return snapshot;
}

/**
 * Capture OS incarnation metadata for `pid` synchronously without blocking or spawning
 * unnecessarily for `process.pid`.
 */
export function captureProcessIdentitySnapshot(
  pid: number,
  deps?: ProcessInspectionDeps,
): ProcessIdentitySnapshot | null {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (pid === process.pid && !deps) {
    return getSelfProcessSnapshot();
  }
  const platform = deps?.platform ?? process.platform;
  if (platform === "linux") {
    const linux = inspectLinuxProcessSnapshot(pid, deps);
    if (linux.readable) return linux.snapshot;
    const runPs = deps?.runPsSync ?? defaultRunPsSync;
    const psOut = runPs(pid);
    const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
    if (!parsed) return linux.snapshot;
    return {
      startedAtMs: parsed.startedAtMs,
      linuxStartTicks: linux.snapshot.linuxStartTicks ?? null,
      bootId: linux.snapshot.bootId ?? null,
      processHint: parsed.processHint ?? linux.snapshot.processHint ?? null,
    };
  }
  if (platform === "win32") {
    if (pid === process.pid) {
      return getSelfProcessSnapshot(deps);
    }
    return null;
  }
  const runPs = deps?.runPsSync ?? defaultRunPsSync;
  const psOut = runPs(pid);
  const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
  if (!parsed) {
    if (pid === process.pid) return getSelfProcessSnapshot(deps);
    return null;
  }
  return {
    startedAtMs: parsed.startedAtMs,
    linuxStartTicks: null,
    bootId: null,
    processHint: parsed.processHint,
  };
}

type SignalProbeResult = "alive" | "eperm" | "esrch" | "error";

function probeSignal(pid: number, killFn: (pid: number, sig: 0) => void): SignalProbeResult {
  try {
    killFn(pid, 0);
    return "alive";
  } catch (err: any) {
    const code = err && typeof err === "object" ? err.code : undefined;
    if (code === "ESRCH") return "esrch";
    if (code === "EPERM") return "eperm";
    return "error";
  }
}

/**
 * Determine whether the lock holder described by `record` is `"live"`, `"exited"`,
 * or `"unverifiable"`.
 *
 * Precedence rules:
 * - Invalid PID or `ESRCH` -> `"exited"`.
 * - Signal `0` succeeds AND no incarnation metadata -> `"live"` (legacy lock compat).
 * - `EPERM` AND no incarnation metadata -> `"unverifiable"` (never clobber unprovable locks).
 * - Signal `0` succeeds OR `EPERM`, WITH incarnation metadata -> verify OS incarnation:
 *   mismatch -> `"exited"` (PID reuse caught even under `EPERM`); match -> `"live"`;
 *   unreadable/unavailable inspection -> `"unverifiable"` (or `"exited"` if re-probe yields `ESRCH`).
 */
export function inspectLockHolderLiveness(
  record: Pick<AgentLockRecordLike, "pid"> & Partial<Omit<AgentLockRecordLike, "pid">>,
  deps?: ProcessInspectionDeps,
): LockHolderLiveness {
  if (!record || typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) {
    return "exited";
  }

  const killFn = deps?.killFn ?? defaultKillFn;
  const platform = deps?.platform ?? process.platform;
  const hasStartTime =
    typeof record.startedAtMs === "number" &&
    Number.isFinite(record.startedAtMs) &&
    record.startedAtMs > 0;
  const hasLinuxIncarnation =
    typeof record.linuxStartTicks === "string" &&
    record.linuxStartTicks.length > 0 &&
    typeof record.bootId === "string" &&
    record.bootId.length > 0;
  const hasIncarnation = hasStartTime || hasLinuxIncarnation;

  const initialSignal = probeSignal(record.pid, killFn);
  if (initialSignal === "esrch") return "exited";

  if (!hasIncarnation) {
    return initialSignal === "alive" ? "live" : "unverifiable";
  }

  if (initialSignal === "error") {
    return "unverifiable";
  }

  if (platform === "linux") {
    const linux = inspectLinuxProcessSnapshot(record.pid, deps);
    if (
      hasLinuxIncarnation &&
      linux.snapshot.linuxStartTicks &&
      linux.snapshot.bootId
    ) {
      return linux.snapshot.linuxStartTicks === record.linuxStartTicks &&
        linux.snapshot.bootId === record.bootId
        ? "live"
        : "exited";
    }
    if (hasStartTime && linux.snapshot.startedAtMs !== null) {
      return Math.abs(linux.snapshot.startedAtMs - record.startedAtMs!) <= START_TIME_TOLERANCE_MS
        ? "live"
        : "exited";
    }
    if (hasStartTime) {
      const runPs = deps?.runPsSync ?? defaultRunPsSync;
      const psOut = runPs(record.pid);
      const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
      if (parsed) {
        return Math.abs(parsed.startedAtMs - record.startedAtMs!) <= START_TIME_TOLERANCE_MS
          ? "live"
          : "exited";
      }
    }
    return probeSignal(record.pid, killFn) === "esrch" ? "exited" : "unverifiable";
  }

  if (platform === "win32") {
    if (record.pid === process.pid && !deps && hasStartTime) {
      const self = getSelfProcessSnapshot();
      if (self.startedAtMs !== null) {
        return Math.abs(self.startedAtMs - record.startedAtMs!) <= START_TIME_TOLERANCE_MS
          ? "live"
          : "exited";
      }
    }
    return probeSignal(record.pid, killFn) === "esrch" ? "exited" : "unverifiable";
  }

  // macOS (`darwin`) & other POSIX systems
  if (record.pid === process.pid && !deps && hasStartTime) {
    const self = getSelfProcessSnapshot();
    if (self.startedAtMs !== null) {
      return Math.abs(self.startedAtMs - record.startedAtMs!) <= START_TIME_TOLERANCE_MS
        ? "live"
        : "exited";
    }
  }

  if (hasStartTime) {
    const runPs = deps?.runPsSync ?? defaultRunPsSync;
    const psOut = runPs(record.pid);
    const parsed = psOut ? parsePsLstartAndComm(psOut) : null;
    if (parsed) {
      return Math.abs(parsed.startedAtMs - record.startedAtMs!) <= START_TIME_TOLERANCE_MS
        ? "live"
        : "exited";
    }
  }

  return probeSignal(record.pid, killFn) === "esrch" ? "exited" : "unverifiable";
}

function toStatIdentity(st: Stats): LockStatIdentity {
  return {
    dev: Number(st.dev),
    ino: Number(st.ino),
    mtimeMs: Number(st.mtimeMs),
    size: Number(st.size),
  };
}

function safeLstat(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function readBoundedFdUtf8(fd: number, maxBytes: number): string | null {
  const chunks: Buffer[] = [];
  let total = 0;
  const buf = Buffer.allocUnsafe(Math.min(8192, maxBytes + 1));
  while (true) {
    const remaining = maxBytes + 1 - total;
    const toRead = Math.min(buf.length, remaining);
    if (toRead <= 0) return null;
    const n = readSync(fd, buf, 0, toRead, null);
    if (n === 0) break;
    total += n;
    if (total > maxBytes) return null;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Single-FD, symlink-refusing lock file reader (`O_RDONLY | O_NOFOLLOW`).
 * Preserves explicit `{ kind: "symlink" }` so callers never unlink symlink targets.
 */
export function readLockSnapshot<T extends AgentLockRecordLike = AgentLockRecordLike>(
  file: string,
  maxBytes: number,
): LockReadSnapshot<T> {
  const preStat = safeLstat(file);
  if (!preStat) return { kind: "missing" };
  if (preStat.isSymbolicLink()) return { kind: "symlink" };
  if (!preStat.isFile()) return { kind: "missing" };

  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err: any) {
    const code = err && typeof err === "object" ? err.code : undefined;
    if (code === "ELOOP") return { kind: "symlink" };
    return { kind: "missing" };
  }

  try {
    const fst = fstatSync(fd);
    if (fst.isSymbolicLink()) return { kind: "symlink" };
    if (!fst.isFile()) return { kind: "missing" };
    const stat = toStatIdentity(fst);
    if (fst.size > maxBytes) {
      return { kind: "corrupt", stat };
    }
    const text = readBoundedFdUtf8(fd, maxBytes);
    if (text === null) {
      return { kind: "corrupt", stat };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { kind: "corrupt", stat };
    }
    if (
      !parsed ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      Object.prototype.hasOwnProperty.call(parsed, "__proto__") ||
      typeof (parsed as Record<string, unknown>).pid !== "number" ||
      typeof (parsed as Record<string, unknown>).agentId !== "string"
    ) {
      return { kind: "corrupt", stat };
    }
    return { kind: "ok", stat, record: parsed as T };
  } catch {
    return { kind: "missing" };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

/**
 * Unlink `file` ONLY if it still refers to the exact same `(dev, ino)` and `lockNonce`
 * (or `mtimeMs` for corrupt/legacy locks) observed in `snapshot`.
 */
export function unlinkIfSameLockSnapshot(
  file: string,
  snapshot: LockReadSnapshot<AgentLockRecordLike>,
  maxBytes = 64 * 1024,
): boolean {
  if (snapshot.kind !== "ok" && snapshot.kind !== "corrupt") {
    return false;
  }
  const curStat = safeLstat(file);
  if (!curStat || curStat.isSymbolicLink() || !curStat.isFile()) {
    return false;
  }
  if (Number(curStat.dev) !== snapshot.stat.dev || Number(curStat.ino) !== snapshot.stat.ino) {
    return false;
  }

  const curSnap = readLockSnapshot<AgentLockRecordLike>(file, maxBytes);
  if (curSnap.kind === "missing" || curSnap.kind === "symlink") {
    return false;
  }
  if (curSnap.stat.dev !== snapshot.stat.dev || curSnap.stat.ino !== snapshot.stat.ino) {
    return false;
  }

  if (snapshot.kind === "ok") {
    if (curSnap.kind !== "ok") return false;
    if (snapshot.record.lockNonce) {
      if (curSnap.record.lockNonce !== snapshot.record.lockNonce) return false;
    } else {
      if (
        curSnap.stat.mtimeMs !== snapshot.stat.mtimeMs ||
        curSnap.record.pid !== snapshot.record.pid ||
        curSnap.record.updatedAt !== snapshot.record.updatedAt
      ) {
        return false;
      }
    }
  } else {
    if (curSnap.kind !== "corrupt") return false;
    if (curSnap.stat.mtimeMs !== snapshot.stat.mtimeMs) return false;
  }

  try {
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

export function generateLockNonce(): string {
  return randomBytes(8).toString("hex");
}

/**
 * Atomically write a lock file via a private `.p.<pid>.<nonce>.tmp` staging file
 * (`flag: "wx"`, `0o600`), preventing concurrent staging collisions and symlink overwrites.
 */
export function writeLockFileAtomically(opts: {
  lockDir: string;
  file: string;
  lockNonce: string;
  data: unknown;
  isSafeDir: (dir: string) => boolean;
  isSafeTarget: (file: string) => boolean;
  deps?: {
    chmodFn?: (path: string, mode: number) => void;
    renameFn?: (oldPath: string, newPath: string) => void;
  };
}): void {
  const { lockDir, file, lockNonce, data, isSafeDir, isSafeTarget, deps } = opts;
  const tmp = join(lockDir, `.p.${process.pid}.${lockNonce}.tmp`);
  const chmod = deps?.chmodFn ?? chmodSync;
  const rename = deps?.renameFn ?? renameSync;

  if (!isSafeDir(lockDir) || !isSafeTarget(file)) {
    throw new Error("Refusing to write lock into unsafe directory or target");
  }

  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });

    if (process.platform !== "win32") {
      // Enforce 0o600 on the private staging file BEFORE publishing via renameSync.
      // Never chmodSync(file) post-rename: another process may legitimately unlink `file`
      // immediately after renameSync, which would cause post-rename chmodSync to fail with ENOENT.
      chmod(tmp, 0o600);
    }

    if (!isSafeDir(lockDir) || !isSafeTarget(file)) {
      throw new Error("Refusing to replace unsafe lock target after staging");
    }

    try {
      rename(tmp, file);
    } catch (err: any) {
      if (process.platform === "win32" && (err?.code === "EPERM" || err?.code === "EACCES")) {
        if (!isSafeTarget(file)) {
          throw new Error("Refusing to overwrite unsafe Windows lock target");
        }
        copyFileSync(tmp, file);
        try {
          unlinkSync(tmp);
        } catch {}
      } else {
        throw err;
      }
    }
  } finally {
    if (safeLstat(tmp)) {
      try {
        unlinkSync(tmp);
      } catch {}
    }
  }
}
