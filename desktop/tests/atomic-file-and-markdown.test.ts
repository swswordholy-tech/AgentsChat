import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRegularFileBounded, writeFileAtomically } from "../src/atomic-file.js";
import { DesktopSettingsStore, DEFAULT_DESKTOP_SETTINGS } from "../src/settings-store.js";
import {
  fenceMarkdownBlock,
  formatSafeMarkdownTranscript,
  maxBacktickRunLength,
} from "../src/shared/markdown-fence.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Atomic private-temp file IO & DesktopSettingsStore hardening (Orca M11)", () => {
  test("writeFileAtomically enforces 0600 mode, leaves zero .tmp residue, and refuses symlinks", () => {
    const dir = makeTempDir("ac-atomic-");
    const target = join(dir, "config.json");

    writeFileAtomically(target, JSON.stringify({ a: 1 }), { mode: 0o600 });
    expect(readRegularFileBounded(target)).toBe('{"a":1}');
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Atomic overwrite updates cleanly
    writeFileAtomically(target, JSON.stringify({ a: 2 }), { mode: 0o600 });
    expect(readRegularFileBounded(target)).toBe('{"a":2}');
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Symlink target refused on both read and write
    const realSecret = join(dir, "victim.txt");
    writeFileSync(realSecret, "untouched");
    const symTarget = join(dir, "link.json");
    symlinkSync(realSecret, symTarget);

    expect(() => readRegularFileBounded(symTarget)).toThrow(/symlink/i);
    expect(() => writeFileAtomically(symTarget, "overwrite")).toThrow(/symlink/i);
    expect(readFileSync(realSecret, "utf8")).toBe("untouched");
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Symlinked parent dir refused
    const symParent = join(dir, "linked-dir");
    symlinkSync(dir, symParent);
    expect(() => writeFileAtomically(join(symParent, "x.json"), "bad")).toThrow(/symlink/i);
  });

  test("exclusive atomic publish via linkSync prevents overwrites and leaves no temp files", () => {
    const dir = makeTempDir("ac-excl-");
    const credFile = join(dir, "bot.json");

    writeFileAtomically(credFile, '{"token":"first"}', { exclusive: true, mode: 0o600 });
    expect(readFileSync(credFile, "utf8")).toBe('{"token":"first"}');

    let caughtCode = "";
    try {
      writeFileAtomically(credFile, '{"token":"second"}', { exclusive: true, mode: 0o600 });
    } catch (err: any) {
      caughtCode = String(err?.code ?? "");
    }
    expect(caughtCode).toBe("EEXIST");
    expect(readFileSync(credFile, "utf8")).toBe('{"token":"first"}');
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("readRegularFileBounded enforces maxBytes cap and DesktopSettingsStore resists symlink & oversized files", () => {
    const dir = makeTempDir("ac-settings-");
    const bigFile = join(dir, "big.json");
    writeFileSync(bigFile, "x".repeat(2048));
    expect(() => readRegularFileBounded(bigFile, 1024)).toThrow(/exceeds max byte limit/i);

    const settingsPath = join(dir, "settings.json");
    const store = new DesktopSettingsStore(settingsPath);
    store.save({ theme: "dark", localServerPort: 9123 });
    expect(store.load()).toMatchObject({ theme: "dark", localServerPort: 9123 });
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);

    // Symlinked settings path falls back to defaults on load and throws on save
    const symSettings = join(dir, "sym-settings.json");
    symlinkSync(settingsPath, symSettings);
    const symStore = new DesktopSettingsStore(symSettings);
    expect(symStore.load()).toEqual(DEFAULT_DESKTOP_SETTINGS);
    expect(() => symStore.save({ theme: "light" })).toThrow(/symlink/i);
  });
});

describe("Linear-time maxBacktickRunLength & safe Markdown transcript fencing (Orca M11)", () => {
  test("computes longest backtick run in O(N) without regex or spread-arg stack overflow", () => {
    expect(maxBacktickRunLength("plain text")).toBe(0);
    expect(maxBacktickRunLength("inline `code` and ```block```")).toBe(3);
    expect(maxBacktickRunLength("``````6 ticks`````` and ````4````")).toBe(6);

    // 100,000 repeated "`a" pairs would overflow `Math.max(...matches)` on many engines; linear scan stays O(1) stack.
    const stress = "`a".repeat(100_000) + "`````x" + "`b".repeat(10_000);
    expect(maxBacktickRunLength(stress)).toBe(5);
  });

  test("fenceMarkdownBlock chooses delimiter strictly longer than any embedded backticks and strips Bidi controls", () => {
    const tricky = "Look:\n```ts\nconst x = ````nested````;\n```\u202e";
    const fenced = fenceMarkdownBlock(tricky, "md");
    expect(fenced.startsWith("`````md\n")).toBe(true);
    expect(fenced.endsWith("\n`````")).toBe(true);
    expect(fenced).not.toContain("\u202e");
  });

  test("formatSafeMarkdownTranscript safely fences code/multi-line replies and optionally redacts secrets", () => {
    const md = formatSafeMarkdownTranscript(
      "Ops\u202e Room",
      [
        {
          senderName: "BotA",
          senderId: "bot-a",
          timestamp: "2026-12-23T00:00:00Z",
          content: "Here is a snippet:\n```sh\ncurl -H 'Authorization: Bearer sk-supersecret123456'\n```",
        },
      ],
      { exportedAtIso: "2026-12-23T01:00:00Z", redactSecrets: true },
    );

    expect(md).toContain("# Ops Room");
    expect(md).toContain("````text\n");
    expect(md).not.toContain("sk-supersecret123456");
    expect(md).toContain("[redacted]");
  });
});
