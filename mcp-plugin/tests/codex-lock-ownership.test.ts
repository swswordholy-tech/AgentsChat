import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createExclusiveCodexLock,
  parseCodexLockRecord,
  removeDeadCodexLock,
  removeOwnedCodexLock,
} from "../codex/lock.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ac-codex-lock-"));
  tempDirs.push(dir);
  return dir;
}

describe("Codex manager & bridge PID-reuse & TOCTOU-safe lock ownership (Orca M14)", () => {
  test("createExclusiveCodexLock writes incarnation JSON + nonce and removeOwnedCodexLock enforces nonce ownership", () => {
    const dir = makeTempDir();
    const lock = join(dir, "bridge.lock");

    const { nonce } = createExclusiveCodexLock(lock);
    const parsed = parseCodexLockRecord(readFileSync(lock, "utf8"));
    expect(parsed?.pid).toBe(process.pid);
    expect(parsed?.lockNonce).toBe(nonce);

    // Wrong nonce refuses to unlink even when pid matches process.pid
    expect(removeOwnedCodexLock(lock, "wrong-nonce")).toBe(false);
    expect(existsSync(lock)).toBe(true);

    // Live self lock is never removed by removeDeadCodexLock
    expect(removeDeadCodexLock(lock)).toBe(false);
    expect(existsSync(lock)).toBe(true);

    // Matching nonce releases cleanly
    expect(removeOwnedCodexLock(lock, nonce)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  test("removeDeadCodexLock detects PID reuse when startedAtMs mismatches live process.pid, while preserving symlink safety", () => {
    const dir = makeTempDir();
    const lock = join(dir, "manager.lock");

    // Simulate PID reuse: lock claims current live PID, but started 10 years ago -> must be detected as exited!
    writeFileSync(
      lock,
      JSON.stringify({
        pid: process.pid,
        lockNonce: "stale-nonce-1",
        startedAtMs: 1_000_000,
        linuxStartTicks: "1",
        bootId: "00000000-0000-0000-0000-000000000000",
        processHint: "node",
      }),
      { mode: 0o600 },
    );
    expect(removeDeadCodexLock(lock)).toBe(true);
    expect(existsSync(lock)).toBe(false);

    // Legacy plain-integer PID compatibility: dead PID removed, live PID kept, symlink untouched
    writeFileSync(lock, "2147483647");
    expect(removeDeadCodexLock(lock)).toBe(true);
    expect(existsSync(lock)).toBe(false);

    writeFileSync(lock, String(process.pid));
    expect(removeDeadCodexLock(lock)).toBe(false);
    expect(removeOwnedCodexLock(lock)).toBe(true);
    expect(existsSync(lock)).toBe(false);

    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    symlinkSync(victim, lock);
    expect(removeDeadCodexLock(lock)).toBe(false);
    expect(removeOwnedCodexLock(lock)).toBe(false);
    expect(lstatSync(lock).isSymbolicLink()).toBe(true);
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });
});
