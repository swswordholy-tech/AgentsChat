import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyBackgroundActivationPolicy,
  isBackgroundLaunch,
  isSmokeLaunch,
  isWindowlessLaunch,
  revealWindowSafely,
  shouldShowWindowOnCreate,
  type ActivationPolicyApp,
  type RevealableWindow,
} from "../src/activation-policy.js";

describe("Desktop Activation Policy (M2)", () => {
  test("activation-policy.ts has zero runtime imports from electron", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "activation-policy.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']electron["']/);
    expect(src).not.toMatch(/require\(["']electron["']\)/);
  });

  test("env launch predicates classify foreground, background, and smoke launches accurately", () => {
    expect(isSmokeLaunch({})).toBe(false);
    expect(isSmokeLaunch({ AGENTSCHAT_DESKTOP_SMOKE_TEST: "0" })).toBe(false);
    expect(isSmokeLaunch({ AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" })).toBe(true);

    expect(isBackgroundLaunch({})).toBe(false);
    expect(isBackgroundLaunch({ AGENTSCHAT_BACKGROUND_LAUNCH: "0" })).toBe(false);
    expect(isBackgroundLaunch({ AGENTSCHAT_BACKGROUND_LAUNCH: "1" })).toBe(true);
    expect(isBackgroundLaunch({ AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" })).toBe(true);
    expect(
      isBackgroundLaunch({ AGENTSCHAT_BACKGROUND_LAUNCH: "1", AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" }),
    ).toBe(true);

    expect(isWindowlessLaunch({})).toBe(false);
    expect(isWindowlessLaunch({ AGENTSCHAT_BACKGROUND_LAUNCH: "1" })).toBe(true);
    expect(isWindowlessLaunch({ AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" })).toBe(true);
  });

  test("shouldShowWindowOnCreate respects windowless launches and startHidden", () => {
    expect(shouldShowWindowOnCreate({ env: {} })).toBe(true);
    expect(shouldShowWindowOnCreate({ env: {}, startHidden: false })).toBe(true);
    expect(shouldShowWindowOnCreate({ env: {}, startHidden: true })).toBe(false);
    expect(shouldShowWindowOnCreate({ env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" } })).toBe(false);
    expect(shouldShowWindowOnCreate({ env: { AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" } })).toBe(false);
    expect(
      shouldShowWindowOnCreate({ env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" }, startHidden: false }),
    ).toBe(false);
  });

  test("applyBackgroundActivationPolicy hides dock and sets accessory policy only on macOS windowless launches", () => {
    const calls: string[] = [];
    const mockApp: ActivationPolicyApp = {
      dock: {
        hide: () => calls.push("dock.hide"),
      },
      setActivationPolicy: (policy) => calls.push(`policy:${policy}`),
    };

    // Foreground macOS launch: no-op
    expect(
      applyBackgroundActivationPolicy({ app: mockApp, env: {}, platform: "darwin" }),
    ).toBe(false);
    expect(calls).toEqual([]);

    // Non-macOS background launch: no-op
    expect(
      applyBackgroundActivationPolicy({
        app: mockApp,
        env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" },
        platform: "linux",
      }),
    ).toBe(false);
    expect(
      applyBackgroundActivationPolicy({
        app: mockApp,
        env: { AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" },
        platform: "win32",
      }),
    ).toBe(false);
    expect(calls).toEqual([]);

    // Background macOS launch: hides dock + sets accessory
    expect(
      applyBackgroundActivationPolicy({
        app: mockApp,
        env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" },
        platform: "darwin",
      }),
    ).toBe(true);
    expect(calls).toEqual(["dock.hide", "policy:accessory"]);

    // Smoke macOS launch: hides dock + sets accessory
    calls.length = 0;
    expect(
      applyBackgroundActivationPolicy({
        app: mockApp,
        env: { AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" },
        platform: "darwin",
      }),
    ).toBe(true);
    expect(calls).toEqual(["dock.hide", "policy:accessory"]);
  });

  test("applyBackgroundActivationPolicy handles missing dock and catches thrown errors cleanly", () => {
    const partialApp: ActivationPolicyApp = {
      setActivationPolicy: () => {},
    };
    expect(
      applyBackgroundActivationPolicy({
        app: partialApp,
        env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" },
        platform: "darwin",
      }),
    ).toBe(true);

    const warnings: Array<{ message: string; error: unknown }> = [];
    const policyCalls: string[] = [];
    const throwingApp: ActivationPolicyApp = {
      dock: {
        hide: () => {
          throw new Error("dock unavailable");
        },
      },
      setActivationPolicy: (policy) => {
        policyCalls.push(policy);
      },
    };
    expect(
      applyBackgroundActivationPolicy({
        app: throwingApp,
        env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" },
        platform: "darwin",
        warn: (message, error) => warnings.push({ message, error }),
      }),
    ).toBe(false);
    expect(policyCalls).toEqual(["accessory"]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]?.message).toContain("Dock");

    const policyWarnings: Array<{ message: string; error: unknown }> = [];
    const dockCalls: string[] = [];
    const policyThrowingApp: ActivationPolicyApp = {
      dock: {
        hide: () => {
          dockCalls.push("hide");
        },
      },
      setActivationPolicy: () => {
        throw new Error("activation policy unavailable");
      },
    };
    expect(
      applyBackgroundActivationPolicy({
        app: policyThrowingApp,
        env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" },
        platform: "darwin",
        warn: (message, error) => policyWarnings.push({ message, error }),
      }),
    ).toBe(false);
    expect(dockCalls).toEqual(["hide"]);
    expect(policyWarnings.length).toBe(1);
    expect(policyWarnings[0]?.message).toContain("activation policy");
  });

  test("revealWindowSafely suppresses window presentation in windowless mode and reveals properly in foreground", () => {
    const createMockWindow = (opts?: { destroyed?: boolean; minimized?: boolean; hasShowInactive?: boolean }) => {
      const ops: string[] = [];
      const win: RevealableWindow = {
        isDestroyed: () => Boolean(opts?.destroyed),
        isMinimized: () => Boolean(opts?.minimized),
        restore: () => ops.push("restore"),
        show: () => ops.push("show"),
        ...(opts?.hasShowInactive !== false ? { showInactive: () => ops.push("showInactive") } : {}),
        focus: () => ops.push("focus"),
      };
      return { win, ops };
    };

    expect(revealWindowSafely(null, { env: {} })).toBe(false);
    expect(revealWindowSafely(undefined, { env: {} })).toBe(false);

    const destroyed = createMockWindow({ destroyed: true });
    expect(revealWindowSafely(destroyed.win, { env: {} })).toBe(false);
    expect(destroyed.ops).toEqual([]);

    const bgWin = createMockWindow({ minimized: true });
    expect(revealWindowSafely(bgWin.win, { env: { AGENTSCHAT_BACKGROUND_LAUNCH: "1" } })).toBe(false);
    expect(revealWindowSafely(bgWin.win, { env: { AGENTSCHAT_DESKTOP_SMOKE_TEST: "1" } })).toBe(false);
    expect(bgWin.ops).toEqual([]);

    const inactiveWin = createMockWindow({ minimized: true });
    expect(revealWindowSafely(inactiveWin.win, { env: {}, focus: false })).toBe(true);
    expect(inactiveWin.ops).toEqual(["showInactive"]);

    const inactiveFallbackWin = createMockWindow({ hasShowInactive: false });
    expect(revealWindowSafely(inactiveFallbackWin.win, { env: {}, focus: false })).toBe(true);
    expect(inactiveFallbackWin.ops).toEqual(["show"]);

    const fgMinimized = createMockWindow({ minimized: true });
    expect(revealWindowSafely(fgMinimized.win, { env: {}, focus: true })).toBe(true);
    expect(fgMinimized.ops).toEqual(["restore", "show", "focus"]);

    const fgNormal = createMockWindow({ minimized: false });
    expect(revealWindowSafely(fgNormal.win, { env: {} })).toBe(true);
    expect(fgNormal.ops).toEqual(["show", "focus"]);
  });
});
