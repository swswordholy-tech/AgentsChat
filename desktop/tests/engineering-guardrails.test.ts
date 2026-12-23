import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import {
  auditDesktopIpcContract,
  DESKTOP_IPC_INVOKE_CHANNELS,
  DESKTOP_IPC_PUSH_EVENTS,
  DESKTOP_IPC_SEND_CHANNELS,
  type IpcPreloadScope,
  type PreloadIpcUsage,
} from "../src/shared/ipc-contract.js";

const DESKTOP_ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(DESKTOP_ROOT, "src");
const UI_DIR = join(DESKTOP_ROOT, "ui");

function listFilesRecursive(dir: string, exts: readonly string[]): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...listFilesRecursive(full, exts));
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

function countLines(filePath: string): number {
  const content = readFileSync(filePath, "utf8");
  if (!content) return 0;
  return content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
}

function extractMatches(source: string, pattern: RegExp): string[] {
  const seen = new Set<string>();
  for (const match of source.matchAll(pattern)) {
    if (match[1]) seen.add(match[1]);
  }
  return [...seen].sort();
}

describe("Orca-inspired Desktop Engineering Guardrails (M5)", () => {
  test("Guardrail 1: monotonic file-line ratchet keeps new TS files <= 350L and prevents legacy bloat", () => {
    // Non-increasing grandfathered baselines (may only be lowered as files are decomposed).
    // M7 ratcheted main.ts 3165 -> 3015; M10 ratcheted local-server.ts 1274 -> 1266;
    // M11 graduated identity-authority.ts (<= 350L); M12 ratcheted local-store.ts 674 -> 654!
    const grandfatheredTsCeilings: Record<string, number> = {
      "src/main.ts": 3015,
      "src/local-server.ts": 1266,
      "src/desktop-helpers.ts": 1083,
      "src/local-store.ts": 654,
    };
    const NEW_TS_FILE_MAX_LINES = 350;

    const tsFiles = listFilesRecursive(SRC_DIR, [".ts"]);
    expect(tsFiles.length).toBeGreaterThan(5);

    for (const file of tsFiles) {
      const rel = relative(DESKTOP_ROOT, file).replace(/\\/g, "/");
      const lines = countLines(file);
      const maxAllowed = grandfatheredTsCeilings[rel] ?? NEW_TS_FILE_MAX_LINES;
      expect(
        lines,
        `File-line ratchet exceeded in ${rel}: ${lines} lines > limit ${maxAllowed}. Extract a focused module instead of growing this file.`,
      ).toBeLessThanOrEqual(maxAllowed);
    }

    // Legacy monolithic renderer script ceiling (must never grow silently)
    const localChatLines = countLines(join(UI_DIR, "local-chat.js"));
    expect(localChatLines).toBeLessThanOrEqual(4553);
  });

  test("Guardrail 2: Electron runtime isolation — only src/main.ts may import 'electron' at runtime", () => {
    const tsFiles = listFilesRecursive(SRC_DIR, [".ts"]);
    const runtimeImportRe = /^\s*import\s+(?!type\b)[\s\S]*?\bfrom\s+["']electron["']/m;
    const requireElectronRe = /\brequire\(\s*["']electron["']\s*\)/;

    for (const file of tsFiles) {
      const rel = relative(DESKTOP_ROOT, file).replace(/\\/g, "/");
      if (rel === "src/main.ts") continue;
      const src = readFileSync(file, "utf8");
      expect(
        runtimeImportRe.test(src) || requireElectronRe.test(src),
        `${rel} must not import 'electron' at runtime; keep pure policy/shared/data modules decoupled from Electron.`,
      ).toBe(false);
    }
  });

  test("Guardrail 3: Shared IPC contract matches main.ts and enforces strict preload trust boundaries", () => {
    const mainSrc = readFileSync(join(SRC_DIR, "main.ts"), "utf8");
    const mainInventory = {
      handleChannels: extractMatches(mainSrc, /ipcMain\.handle\(\s*["'](desktop:[^"']+)["']/g),
      onChannels: extractMatches(mainSrc, /ipcMain\.on\(\s*["'](desktop:[^"']+)["']/g),
      pushEvents: extractMatches(mainSrc, /safeSendToWebContents\([^,]+,\s*["'](desktop:[^"']+)["']/g),
    };

    const preloadSpecs: Array<{ file: string; scope: IpcPreloadScope }> = [
      { file: "preload.cjs", scope: "shell" },
      { file: "local-preload.cjs", scope: "local" },
      { file: "settings-preload.cjs", scope: "settings" },
      { file: "find-preload.cjs", scope: "find" },
      { file: "cloud-preload.cjs", scope: "cloud" },
    ];

    const preloadUsages: PreloadIpcUsage[] = preloadSpecs.map(({ file, scope }) => {
      const src = readFileSync(join(UI_DIR, file), "utf8");
      // Strip block & line comments so docstrings mentioning contextBridge do not trigger false positives.
      const stripped = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      return {
        scope,
        invokeChannels: extractMatches(stripped, /ipcRenderer\.invoke\(\s*["'](desktop:[^"']+)["']/g),
        sendChannels: extractMatches(stripped, /ipcRenderer\.send\(\s*["'](desktop:[^"']+)["']/g),
        listenEvents: extractMatches(stripped, /ipcRenderer\.on\(\s*["'](desktop:[^"']+)["']/g),
        exposesMainWorld: /contextBridge\.exposeInMainWorld\s*\(/.test(stripped),
      };
    });

    const audit = auditDesktopIpcContract(mainInventory, preloadUsages);
    expect(audit.violations).toEqual([]);
    expect(audit.ok).toBe(true);

    // Sanity check: all registered channels are actually accounted for
    expect(mainInventory.handleChannels.length).toBe(Object.keys(DESKTOP_IPC_INVOKE_CHANNELS).length);
    expect(mainInventory.onChannels.length).toBe(Object.keys(DESKTOP_IPC_SEND_CHANNELS).length);
    expect(mainInventory.pushEvents.length).toBe(Object.keys(DESKTOP_IPC_PUSH_EVENTS).length);
  });

  test("Guardrail 3b: auditDesktopIpcContract rejects undeclared channels, cloud privilege escalation, and cross-scope leaks", () => {
    const validMain = {
      handleChannels: Object.keys(DESKTOP_IPC_INVOKE_CHANNELS),
      onChannels: Object.keys(DESKTOP_IPC_SEND_CHANNELS),
      pushEvents: Object.keys(DESKTOP_IPC_PUSH_EVENTS),
    };

    const leaked = auditDesktopIpcContract(
      { ...validMain, handleChannels: [...validMain.handleChannels, "desktop:secret-backdoor"] },
      [
        {
          scope: "cloud",
          invokeChannels: ["desktop:open-data-folder"],
          sendChannels: [],
          listenEvents: [],
          exposesMainWorld: true,
        },
        {
          scope: "local",
          invokeChannels: ["desktop:save-desktop-settings"],
          sendChannels: [],
          listenEvents: ["desktop:find-state"],
          exposesMainWorld: true,
        },
      ],
    );

    expect(leaked.ok).toBe(false);
    expect(leaked.violations.some((v) => v.includes("desktop:secret-backdoor"))).toBe(true);
    expect(leaked.violations.some((v) => v.includes("exposeInMainWorld"))).toBe(true);
    expect(leaked.violations.some((v) => v.includes('preload (cloud) invokes "desktop:open-data-folder"'))).toBe(true);
    expect(leaked.violations.some((v) => v.includes('preload (local) invokes "desktop:save-desktop-settings"'))).toBe(
      true,
    );
    expect(leaked.violations.some((v) => v.includes('preload (local) listens to "desktop:find-state"'))).toBe(true);
  });

  test("Guardrail 4: CJK IME Enter guard covers every text-input/composer keydown handler across desktop/ui", () => {
    // Verify the helper itself checks both isComposing and legacy WebKit/Electron keyCode === 229.
    const localChatSrc = readFileSync(join(UI_DIR, "local-chat.js"), "utf8");
    expect(localChatSrc).toMatch(/function\s+isImeComposing\b[\s\S]{0,160}isComposing[\s\S]{0,60}229/);

    // Check every text-entry / composer / search / switcher / port input Enter handler across UI files.
    const guardedEnterSites: Array<{ file: string; anchor: RegExp; windowChars: number }> = [
      { file: "local-chat.js", anchor: /const onFieldKey = \(ev\) => \{/, windowChars: 420 },
      { file: "local-chat.js", anchor: /const onFormKey = \(ev\) => \{/, windowChars: 240 },
      { file: "local-chat.js", anchor: /switcherInput\.addEventListener\("keydown", \(ev\) => \{/, windowChars: 240 },
      { file: "local-chat.js", anchor: /elSearchInput\?\.addEventListener\("keydown", \(ev\) => \{/, windowChars: 240 },
      { file: "local-chat.js", anchor: /elInput\.addEventListener\("keydown", \(ev\) => \{/, windowChars: 240 },
      { file: "find.html", anchor: /document\.addEventListener\("keydown", \(ev\) => \{/, windowChars: 360 },
      { file: "settings.html", anchor: /prefLocalPort\?\.addEventListener\("keydown", \(ev\) => \{/, windowChars: 240 },
    ];

    const imeGuardRe = /\b(?:isImeComposing\s*\(|(?:ev|e|event)\.isComposing|keyCode\s*===\s*229)\b/;

    for (const site of guardedEnterSites) {
      const src = readFileSync(join(UI_DIR, site.file), "utf8");
      const m = site.anchor.exec(src);
      expect(m, `Expected keydown handler ${site.anchor} in desktop/ui/${site.file}`).not.toBeNull();
      const snippet = src.slice(m!.index, m!.index + site.windowChars);
      expect(
        imeGuardRe.test(snippet),
        `Missing IME composition guard (isComposing / keyCode === 229 / isImeComposing) in desktop/ui/${site.file} near ${site.anchor}`,
      ).toBe(true);
    }
  });
});
