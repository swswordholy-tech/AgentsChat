import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureProcessIdentitySnapshot,
  inspectLockHolderLiveness,
  parseLinuxAuxvClkTck,
  parseLinuxBootTimeSeconds,
  parseLinuxProcStat,
  parsePsLstartAndComm,
  readLockSnapshot,
  sanitizeProcessHint,
  START_TIME_TOLERANCE_MS,
  unlinkIfSameLockSnapshot,
  writeLockFileAtomically,
} from "../src/lock-ownership.ts";
import { acquireAgentLock, checkAgentLock, lockFilePath, readAgentLock, releaseAgentLock } from "../src/session-bind.ts";

function makeProcStatLine(comm: string, startTicks: string): string {
  // Fields 3..21 (19 fields) followed by field 22 (starttime) and extra fields
  const mid = Array.from({ length: 19 }, (_, i) => (i === 0 ? "S" : String(i))).join(" ");
  return `4242 (${comm}) ${mid} ${startTicks} 0 0`;
}

describe("M1: lock-ownership & PID-reuse hardening", () => {
  test("parseLinuxProcStat handles spaces and nested parentheses in comm", () => {
    const simple = parseLinuxProcStat(makeProcStatLine("bun", "123456"));
    expect(simple).toEqual({ startTicks: "123456", startTicksNum: 123456, comm: "bun" });

    const nested = parseLinuxProcStat(makeProcStatLine("Web Content (foo) bar", "987654321"));
    expect(nested).toEqual({
      startTicks: "987654321",
      startTicksNum: 987654321,
      comm: "Web Content (foo) bar",
    });

    expect(parseLinuxProcStat("invalid-no-parens")).toBeNull();
    expect(parseLinuxProcStat("42 (incomplete")).toBeNull();
    expect(parseLinuxProcStat("42 (bun) S 1 2 3")).toBeNull();
  });

  test("parseLinuxBootTimeSeconds & parseLinuxAuxvClkTck parse procfs metadata", () => {
    expect(parseLinuxBootTimeSeconds("cpu  1 2 3\nbtime 1734900000\nprocesses 99\n")).toBe(1734900000);
    expect(parseLinuxBootTimeSeconds("cpu  1 2 3\n")).toBeNull();

    // 64-bit LE auxv: (AT_CLKTCK=17, 100), (AT_NULL=0, 0)
    const auxv = Buffer.alloc(32);
    auxv.writeBigUInt64LE(17n, 0);
    auxv.writeBigUInt64LE(100n, 8);
    auxv.writeBigUInt64LE(0n, 16);
    auxv.writeBigUInt64LE(0n, 24);
    expect(parseLinuxAuxvClkTck(auxv, { wordSize: 8, littleEndian: true })).toBe(100);
  });

  test("parsePsLstartAndComm trims leading whitespace, appends UTC before Date.parse, and extracts basename", () => {
    const parsed = parsePsLstartAndComm("  Wed Dec 23 17:16:06 2026     /Users/test/.bun/bin/bun\n");
    expect(parsed).toEqual({
      startedAtMs: Date.UTC(2026, 11, 23, 17, 16, 6),
      processHint: "bun",
    });

    const singleDigitDay = parsePsLstartAndComm("Thu Dec  3 07:03:06 2026  node\n");
    expect(singleDigitDay).toEqual({
      startedAtMs: Date.UTC(2026, 11, 3, 7, 3, 6),
      processHint: "node",
    });

    expect(parsePsLstartAndComm("")).toBeNull();
    expect(parsePsLstartAndComm("PID TTY TIME CMD")).toBeNull();
    expect(parsePsLstartAndComm("not a timestamp bun")).toBeNull();
  });

  test("sanitizeProcessHint strips paths, CLI flags, URLs, control chars, and clamps length", () => {
    expect(sanitizeProcessHint("/usr/local/bin/node")).toBe("node");
    expect(sanitizeProcessHint("C:\\Program Files\\Bun\\bun.exe")).toBe("bun.exe");
    expect(sanitizeProcessHint("bun --token=ac_secret_123 https://evil.test/x")).toBe("bun");
    expect(sanitizeProcessHint("bad\x00\u0085proc\n")).toBe("badproc");
    expect(sanitizeProcessHint("x".repeat(120))?.length).toBe(64);
    expect(sanitizeProcessHint("   ")).toBeNull();
  });

  test("inspectLockHolderLiveness enforces ESRCH, EPERM+legacy, and EPERM+incarnation precedence", () => {
    const esrchKill = () => {
      const err: any = new Error("ESRCH");
      err.code = "ESRCH";
      throw err;
    };
    const epermKill = () => {
      const err: any = new Error("EPERM");
      err.code = "EPERM";
      throw err;
    };
    const aliveKill = () => {};

    // Invalid PIDs -> exited
    expect(inspectLockHolderLiveness({ pid: 0, agentId: "a", updatedAt: "" })).toBe("exited");
    expect(inspectLockHolderLiveness({ pid: -5, agentId: "a", updatedAt: "" })).toBe("exited");

    // ESRCH -> exited
    expect(inspectLockHolderLiveness({ pid: 4242, agentId: "a", updatedAt: "" }, { killFn: esrchKill })).toBe("exited");

    // Signal 0 + no incarnation -> live (legacy compat)
    expect(inspectLockHolderLiveness({ pid: 4242, agentId: "a", updatedAt: "" }, { killFn: aliveKill })).toBe("live");

    // EPERM + no incarnation -> unverifiable (never clobbered!)
    expect(inspectLockHolderLiveness({ pid: 4242, agentId: "a", updatedAt: "" }, { killFn: epermKill })).toBe("unverifiable");

    // EPERM + Linux incarnation mismatch -> exited (PID reuse caught even under EPERM!)
    expect(
      inspectLockHolderLiveness(
        {
          pid: 4242,
          agentId: "a",
          updatedAt: "",
          linuxStartTicks: "100",
          bootId: "boot-1",
          startedAtMs: 1_700_000_000_000,
        },
        {
          killFn: epermKill,
          platform: "linux",
          readTextSync: (p) => {
            if (p === "/proc/4242/stat") return makeProcStatLine("other", "999");
            if (p === "/proc/sys/kernel/random/boot_id") return "boot-1\n";
            return null;
          },
        },
      ),
    ).toBe("exited");

    // EPERM + Linux incarnation match -> live
    expect(
      inspectLockHolderLiveness(
        {
          pid: 4242,
          agentId: "a",
          updatedAt: "",
          linuxStartTicks: "100",
          bootId: "boot-1",
        },
        {
          killFn: epermKill,
          platform: "linux",
          readTextSync: (p) => {
            if (p === "/proc/4242/stat") return makeProcStatLine("bun", "100");
            if (p === "/proc/sys/kernel/random/boot_id") return "boot-1\n";
            return null;
          },
        },
      ),
    ).toBe("live");

    // EPERM + macOS ps startedAtMs delta > START_TIME_TOLERANCE_MS -> exited (PID reuse caught!)
    const recordedMs = Date.UTC(2026, 11, 23, 17, 16, 6);
    expect(
      inspectLockHolderLiveness(
        {
          pid: 4242,
          agentId: "a",
          updatedAt: "",
          startedAtMs: recordedMs - (START_TIME_TOLERANCE_MS + 5_000),
        },
        {
          killFn: epermKill,
          platform: "darwin",
          runPsSync: () => "Wed Dec 23 17:16:06 2026     bun\n",
        },
      ),
    ).toBe("exited");

    // EPERM + macOS ps startedAtMs within tolerance -> live
    expect(
      inspectLockHolderLiveness(
        {
          pid: 4242,
          agentId: "a",
          updatedAt: "",
          startedAtMs: recordedMs - 2_000,
        },
        {
          killFn: epermKill,
          platform: "darwin",
          runPsSync: () => "Wed Dec 23 17:16:06 2026     bun\n",
        },
      ),
    ).toBe("live");

    // EPERM + sandboxed/unreadable inspection -> unverifiable
    expect(
      inspectLockHolderLiveness(
        {
          pid: 4242,
          agentId: "a",
          updatedAt: "",
          startedAtMs: recordedMs,
        },
        {
          killFn: epermKill,
          platform: "darwin",
          runPsSync: () => null,
        },
      ),
    ).toBe("unverifiable");
  });

  test("acquireAgentLock captures safe processHint (no argv/secrets) and uses private .p.<pid>.<nonce>.tmp staging", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-m1-acq-"));
    try {
      const lock = acquireAgentLock({
        lockDir: dir,
        agentId: "agent-safe",
        profileName: "SafeBot",
        sessionId: "sess-safe",
        runtime: "claude-code",
        currentPid: process.pid,
      });
      expect(lock).not.toBeNull();
      expect(typeof lock?.lockNonce).toBe("string");
      expect(lock?.lockNonce?.length).toBe(16);
      expect(typeof lock?.startedAtMs).toBe("number");
      if (lock?.processHint) {
        expect(lock.processHint).not.toContain("--");
        expect(lock.processHint).not.toContain("/");
        expect(lock.processHint.length).toBeLessThanOrEqual(64);
      }
      if (process.platform !== "win32") {
        const mode = lstatSync(lockFilePath(dir, "agent-safe")).mode & 0o777;
        expect(mode).toBe(0o600);
      }

      // Concurrent acquisitions do not leave behind .p.*.tmp files or collide
      const lock2 = acquireAgentLock({
        lockDir: dir,
        agentId: "agent-safe",
        profileName: "SafeBot",
        sessionId: "sess-safe",
        currentPid: process.pid,
      });
      expect(lock2?.lockNonce).not.toBe(lock?.lockNonce);
      const leftoverTmp = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
      expect(leftoverTmp).toEqual([]);

      // Self-snapshot caching returns consistent identity for process.pid
      const s1 = captureProcessIdentitySnapshot(process.pid);
      const s2 = captureProcessIdentitySnapshot(process.pid);
      expect(s1).toEqual(s2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unlinkIfSameLockSnapshot & checkAgentLock prevent TOCTOU unlink of replacement lock and preserve symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-m1-toctou-"));
    try {
      const target = join(dir, "outside.lock");
      writeFileSync(target, JSON.stringify({ pid: 999998, agentId: "sym", updatedAt: new Date().toISOString() }));
      const sym = join(dir, "sym.lock");
      symlinkSync(target, sym);
      expect(readLockSnapshot(sym, 64 * 1024)).toEqual({ kind: "symlink" });
      expect(existsSync(target)).toBe(true);

      // Seed a stale lock held by a dead PID
      const staleFile = lockFilePath(dir, "agent-race");
      writeFileSync(
        staleFile,
        JSON.stringify({
          pid: 999997,
          agentId: "agent-race",
          lockNonce: "old-nonce-1111",
          updatedAt: new Date().toISOString(),
        }),
      );

      // Simulate another live process replacing the lock between read and unlink!
      const raceResult = checkAgentLock({
        lockDir: dir,
        agentId: "agent-race",
        currentPid: 888888,
        deps: {
          beforeStaleUnlink: () => {
            acquireAgentLock({
              lockDir: dir,
              agentId: "agent-race",
              profileName: "WinnerBot",
              sessionId: "sess-winner",
              currentPid: process.pid,
            });
          },
        },
      });

      // Must NOT return { locked: false, stale: true } and must NOT unlink WinnerBot's lock!
      expect(raceResult.locked).toBe(true);
      expect(raceResult.holder?.profileName).toBe("WinnerBot");
      expect(raceResult.holder?.pid).toBe(process.pid);
      expect(readAgentLock(dir, "agent-race")?.profileName).toBe("WinnerBot");

      // expectedLockNonce mismatch refuses release
      expect(
        releaseAgentLock({
          lockDir: dir,
          agentId: "agent-race",
          currentPid: process.pid,
          expectedLockNonce: "wrong-nonce",
        }),
      ).toBe(false);
      expect(readAgentLock(dir, "agent-race")?.profileName).toBe("WinnerBot");

      // unlinkIfSameLockSnapshot rejects a snapshot whose lockNonce no longer matches
      const snapA = readLockSnapshot(staleFile, 64 * 1024);
      expect(snapA.kind).toBe("ok");
      acquireAgentLock({
        lockDir: dir,
        agentId: "agent-race",
        profileName: "WinnerBot2",
        currentPid: process.pid,
      });
      expect(unlinkIfSameLockSnapshot(staleFile, snapA)).toBe(false);
      expect(readAgentLock(dir, "agent-race")?.profileName).toBe("WinnerBot2");

      // EPERM unverifiable legacy lock is never unlinked
      const legacyFile = lockFilePath(dir, "agent-eperm");
      writeFileSync(
        legacyFile,
        JSON.stringify({
          pid: 55555,
          agentId: "agent-eperm",
          profileName: "RootOwned",
          updatedAt: new Date().toISOString(),
        }),
      );
      const epermCheck = checkAgentLock({
        lockDir: dir,
        agentId: "agent-eperm",
        currentPid: process.pid,
        deps: {
          inspection: {
            killFn: () => {
              const err: any = new Error("EPERM");
              err.code = "EPERM";
              throw err;
            },
          },
        },
      });
      expect(epermCheck.locked).toBe(true);
      expect(existsSync(legacyFile)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("real child process: catches simulated PID reuse while child is alive, and cleans up after child exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-m1-child-"));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    try {
      await new Promise((r) => setTimeout(r, 120));
      expect(child.pid).toBeGreaterThan(0);

      const lock = acquireAgentLock({
        lockDir: dir,
        agentId: "agent-child",
        profileName: "ChildBot",
        sessionId: "sess-child",
        currentPid: child.pid,
      });
      expect(lock).not.toBeNull();
      expect(lock?.startedAtMs).toBeGreaterThan(0);

      // Live child locks out a different caller
      const liveCheck = checkAgentLock({
        lockDir: dir,
        agentId: "agent-child",
        currentPid: process.pid,
      });
      expect(liveCheck.locked).toBe(true);
      expect(liveCheck.holder?.pid).toBe(child.pid);

      // Tamper startedAtMs by 1 hour in the past to simulate OS PID reuse onto child.pid
      const file = lockFilePath(dir, "agent-child");
      const tampered = JSON.parse(readFileSync(file, "utf8"));
      tampered.startedAtMs = Date.now() - 3_600_000;
      writeFileSync(file, JSON.stringify(tampered));

      const reuseCheck = checkAgentLock({
        lockDir: dir,
        agentId: "agent-child",
        currentPid: process.pid,
      });
      expect(reuseCheck).toEqual({ locked: false, stale: true });
      expect(existsSync(file)).toBe(false);

      // Re-acquire for live child, then kill child and verify exit cleanup
      acquireAgentLock({
        lockDir: dir,
        agentId: "agent-child",
        profileName: "ChildBot",
        currentPid: child.pid,
      });
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));

      const afterExit = checkAgentLock({
        lockDir: dir,
        agentId: "agent-child",
        currentPid: process.pid,
      });
      expect(afterExit).toEqual({ locked: false, stale: true });
      expect(existsSync(file)).toBe(false);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("writeLockFileAtomically chmods staging file before rename and survives immediate post-rename unlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-m1-chmod-race-"));
    try {
      const file = lockFilePath(dir, "agent-chmod-race");
      const lockNonce = "deadbeefcafebabe";
      const events: string[] = [];

      expect(() =>
        writeLockFileAtomically({
          lockDir: dir,
          file,
          lockNonce,
          data: { pid: process.pid, agentId: "agent-chmod-race", updatedAt: new Date().toISOString() },
          isSafeDir: () => true,
          isSafeTarget: () => true,
          deps: {
            chmodFn: (p, mode) => {
              events.push(`chmod:${p === file ? "target" : "staging"}:${mode.toString(8)}`);
              chmodSync(p, mode);
            },
            renameFn: (oldPath, newPath) => {
              events.push("rename");
              renameSync(oldPath, newPath);
              if (process.platform !== "win32") {
                expect(lstatSync(newPath).mode & 0o777).toBe(0o600);
              }
              // Simulate a concurrent actor unlinking the published file immediately after renameSync
              unlinkSync(newPath);
              events.push("concurrent-unlink");
            },
          },
        }),
      ).not.toThrow();

      if (process.platform !== "win32") {
        expect(events).toEqual(["chmod:staging:600", "rename", "concurrent-unlink"]);
      } else {
        expect(events).toEqual(["rename", "concurrent-unlink"]);
      }
      expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("checkAgentLock re-reads replacement holder when a stale corrupt lock is concurrently replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "ac-m1-corrupt-race-"));
    try {
      const file = lockFilePath(dir, "agent-corrupt-race");
      writeFileSync(file, "{corrupt-stale-json");
      const staleTime = new Date(Date.now() - 5_000);
      utimesSync(file, staleTime, staleTime);

      const res = checkAgentLock({
        lockDir: dir,
        agentId: "agent-corrupt-race",
        currentPid: 888888,
        deps: {
          beforeStaleUnlink: () => {
            acquireAgentLock({
              lockDir: dir,
              agentId: "agent-corrupt-race",
              profileName: "CorruptRaceWinner",
              sessionId: "sess-corrupt-winner",
              currentPid: process.pid,
            });
          },
        },
      });

      expect(res.locked).toBe(true);
      expect(res.holder?.profileName).toBe("CorruptRaceWinner");
      expect(res.holder?.pid).toBe(process.pid);
      expect(readAgentLock(dir, "agent-corrupt-race")?.profileName).toBe("CorruptRaceWinner");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
