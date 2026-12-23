/**
 * PID-Reuse & TOCTOU-Safe Lock Ownership for Codex Manager & Bridge (`manager.lock` / `bridge.lock`).
 *
 * Absorbs M1 (`src/lock-ownership.ts` -> Orca `daemon-guard-liveness.ts` + `daemon-pid-identity.ts`)
 * into Codex lock files while preserving 100% compatibility with legacy plain-integer PID lock files.
 */

import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import {
  captureProcessIdentitySnapshot,
  generateLockNonce,
  inspectLockHolderLiveness,
  type AgentLockRecordLike,
} from "../src/lock-ownership.ts";

const MAX_CODEX_LOCK_BYTES = 64 * 1024;

export interface CodexLockRecord extends AgentLockRecordLike {
  readonly pid: number;
  readonly lockNonce?: string;
}

export interface CodexLockParseOpts {
  /** Reject leading/trailing whitespace around plain decimal PIDs (bridge.lock contract). */
  readonly strictNumeric?: boolean;
}

export function parseCodexLockRecord(raw: string, opts: CodexLockParseOpts = {}): CodexLockRecord | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Legacy plain-integer PID format (strict canonical digits: rejects "1e21", "+123", "0x10")
  if (/^\d+$/.test(trimmed)) {
    if (opts.strictNumeric && raw !== trimmed) return null;
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid > 0 ? { pid, agentId: "codex", updatedAt: "" } : null;
  }

  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
      return null;
    }
    const pid = parsed.pid;
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return null;
    return {
      pid,
      agentId: typeof parsed.agentId === "string" && parsed.agentId ? parsed.agentId : "codex",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      ...(typeof parsed.lockNonce === "string" && parsed.lockNonce ? { lockNonce: parsed.lockNonce } : {}),
      ...(typeof parsed.startedAtMs === "number" ? { startedAtMs: parsed.startedAtMs } : {}),
      ...(typeof parsed.linuxStartTicks === "string" ? { linuxStartTicks: parsed.linuxStartTicks } : {}),
      ...(typeof parsed.bootId === "string" ? { bootId: parsed.bootId } : {}),
      ...(typeof parsed.processHint === "string" ? { processHint: parsed.processHint } : {}),
    };
  } catch {
    return null;
  }
}

/** Atomically acquire a `wx` 0600 lock carrying current process incarnation metadata + unique nonce. */
export function createExclusiveCodexLock(file: string): { readonly nonce: string } {
  const identity = captureProcessIdentitySnapshot(process.pid);
  const nonce = generateLockNonce();
  const payload: CodexLockRecord = {
    pid: process.pid,
    agentId: "codex",
    updatedAt: new Date().toISOString(),
    lockNonce: nonce,
    startedAtMs: identity?.startedAtMs ?? null,
    linuxStartTicks: identity?.linuxStartTicks ?? null,
    bootId: identity?.bootId ?? null,
    processHint: identity?.processHint ?? null,
  };
  const fd = openSync(file, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify(payload)); } finally { closeSync(fd); }
  return { nonce };
}

function unlinkIfUnchangedRegularFile(
  file: string,
  expectedStat: { dev: number; ino: number; mtimeMs: number },
  expectedRaw: string,
): boolean {
  try {
    const current = lstatSync(file);
    if (
      current.isSymbolicLink() || !current.isFile() ||
      current.dev !== expectedStat.dev || current.ino !== expectedStat.ino || current.mtimeMs !== expectedStat.mtimeMs
    ) return false;
    if (readFileSync(file, "utf8") !== expectedRaw) return false;
    unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Remove a stale/corrupt Codex lock only after proving exit (PID-reuse & EPERM safe) + `(dev, ino)` verification. */
export function removeDeadCodexLock(file: string, assertSafePath?: () => void, opts: CodexLockParseOpts = {}): boolean {
  let raw: string;
  let stat: { dev: number; ino: number; mtimeMs: number };
  try {
    assertSafePath?.();
    const lst = lstatSync(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_CODEX_LOCK_BYTES) return false;
    stat = { dev: lst.dev, ino: lst.ino, mtimeMs: lst.mtimeMs };
    raw = readFileSync(file, "utf8");
  } catch {
    return false;
  }
  const record = parseCodexLockRecord(raw, opts);
  if (!record) return unlinkIfUnchangedRegularFile(file, stat, raw);
  if (inspectLockHolderLiveness(record) !== "exited") return false;
  return unlinkIfUnchangedRegularFile(file, stat, raw);
}

/** Remove a Codex lock only if owned by THIS process (matching `pid`, optional `lockNonce`, and `(dev, ino)`). */
export function removeOwnedCodexLock(
  file: string,
  expectedNonce?: string,
  assertSafePath?: () => void,
  opts: CodexLockParseOpts = {},
): boolean {
  try {
    assertSafePath?.();
    const lst = lstatSync(file);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_CODEX_LOCK_BYTES) return false;
    const raw = readFileSync(file, "utf8");
    const record = parseCodexLockRecord(raw, opts);
    if (!record || record.pid !== process.pid) return false;
    if (expectedNonce && record.lockNonce && record.lockNonce !== expectedNonce) return false;
    return unlinkIfUnchangedRegularFile(file, { dev: lst.dev, ino: lst.ino, mtimeMs: lst.mtimeMs }, raw);
  } catch {
    return false;
  }
}
