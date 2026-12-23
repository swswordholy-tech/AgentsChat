/**
 * Shared Desktop IPC Contract Registry & Preload Trust-Boundary Auditor.
 *
 * Absorbed from Orca's `src/preload/api-types.ts` and `rpc-send-params.ts`
 * zero-runtime-overhead boundary pattern:
 * - Zero runtime `"electron"` imports (pure TypeScript + types).
 * - Single source of truth for every `desktop:*` invoke handler, one-way send
 *   channel, and main -> renderer push event, plus the exact preload trust
 *   scopes permitted to touch each channel.
 * - Enforced in unit tests (`desktop/tests/engineering-guardrails.test.ts`) to
 *   prevent silent channel drift or privilege escalation across preload worlds
 *   (especially preserving the zero-privilege remote Cloud WebContentsView).
 */

export type IpcPreloadScope = "shell" | "local" | "settings" | "find" | "cloud";

export interface IpcChannelSpec {
  readonly scopes: readonly IpcPreloadScope[];
}

export const DESKTOP_IPC_INVOKE_CHANNELS = {
  // Shell window (primary desktop chrome)
  "desktop:get-state": { scopes: ["shell"] },
  "desktop:switch-workspace": { scopes: ["shell"] },
  "desktop:set-always-on-top": { scopes: ["shell"] },
  "desktop:set-notifications-muted": { scopes: ["shell"] },
  "desktop:set-audio-muted": { scopes: ["shell"] },
  "desktop:open-settings-window": { scopes: ["shell"] },
  "desktop:toggle-local-server": { scopes: ["shell"] },
  "desktop:update-settings": { scopes: ["shell"] },
  "desktop:capture-screenshot": { scopes: ["shell"] },
  "desktop:navigate-cloud-route": { scopes: ["shell"] },
  "desktop:cloud-history": { scopes: ["shell"] },
  "desktop:reload-active": { scopes: ["shell"] },
  "desktop:force-reload-active": { scopes: ["shell"] },
  "desktop:reset-zoom": { scopes: ["shell"] },
  "desktop:copy-cloud-url": { scopes: ["shell"] },
  "desktop:open-cloud-browser": { scopes: ["shell"] },

  // Shared between Shell chrome and embedded Local Mini-Server view
  "desktop:set-theme": { scopes: ["shell", "local"] },
  "desktop:copy-text": { scopes: ["shell", "local"] },

  // Embedded Local Mini-Server view only
  "desktop:open-cloud-path": { scopes: ["local"] },
  "desktop:get-local-server-status": { scopes: ["local"] },
  "desktop:toggle-allow-lan": { scopes: ["local"] },
  "desktop:update-local-settings": { scopes: ["local"] },
  "desktop:get-local-bootstrap": { scopes: ["local"] },
  "desktop:activate-local-profile": { scopes: ["local"] },
  "desktop:register-local-agent": { scopes: ["local"] },

  // Dedicated Settings window only
  "desktop:get-settings-state": { scopes: ["settings"] },
  "desktop:save-desktop-settings": { scopes: ["settings"] },
  "desktop:copy-diagnostics": { scopes: ["settings"] },
  "desktop:open-data-folder": { scopes: ["settings"] },
  "desktop:close-settings-window": { scopes: ["settings"] },
  "desktop:clear-cloud-cache": { scopes: ["settings"] },
  "desktop:check-updates": { scopes: ["settings"] },
  "desktop:reset-window-layout": { scopes: ["settings"] },

  // In-page Find bar view only
  "desktop:find-query": { scopes: ["find"] },
  "desktop:find-step": { scopes: ["find"] },
  "desktop:find-close": { scopes: ["find"] },
} as const satisfies Record<string, IpcChannelSpec>;

export const DESKTOP_IPC_SEND_CHANNELS = {
  // Zero-privilege Cloud preload theme observer (one-way validated signal only)
  "desktop:cloud-theme-observed": { scopes: ["cloud"] },
} as const satisfies Record<string, IpcChannelSpec>;

export const DESKTOP_IPC_PUSH_EVENTS = {
  "desktop:state-changed": { scopes: ["shell"] },
  "desktop:theme-changed": { scopes: ["local"] },
  "desktop:workspace-activated": { scopes: ["local"] },
  "desktop:settings-state-changed": { scopes: ["settings"] },
  "desktop:find-state": { scopes: ["find"] },
  "desktop:find-focus": { scopes: ["find"] },
} as const satisfies Record<string, IpcChannelSpec>;

export type DesktopIpcInvokeChannel = keyof typeof DESKTOP_IPC_INVOKE_CHANNELS;
export type DesktopIpcSendChannel = keyof typeof DESKTOP_IPC_SEND_CHANNELS;
export type DesktopIpcPushEvent = keyof typeof DESKTOP_IPC_PUSH_EVENTS;

export interface PreloadIpcUsage {
  readonly scope: IpcPreloadScope;
  readonly invokeChannels: readonly string[];
  readonly sendChannels: readonly string[];
  readonly listenEvents: readonly string[];
  readonly exposesMainWorld: boolean;
}

export interface MainIpcInventory {
  readonly handleChannels: readonly string[];
  readonly onChannels: readonly string[];
  readonly pushEvents: readonly string[];
}

export interface IpcContractAuditResult {
  readonly ok: boolean;
  readonly violations: readonly string[];
}

function hasOwn<T extends Record<string, unknown>>(obj: T, key: string): key is keyof T & string {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Pure bidirectional parity & privilege-boundary audit between `main.ts`,
 * the canonical contract tables above, and every preload script.
 */
export function auditDesktopIpcContract(
  main: MainIpcInventory,
  preloads: readonly PreloadIpcUsage[],
): IpcContractAuditResult {
  const violations: string[] = [];

  const mainHandles = new Set(main.handleChannels);
  const mainOns = new Set(main.onChannels);
  const mainPushes = new Set(main.pushEvents);

  for (const ch of mainHandles) {
    if (!hasOwn(DESKTOP_IPC_INVOKE_CHANNELS, ch)) {
      violations.push(`Undeclared ipcMain.handle channel in main.ts: "${ch}"`);
    }
  }
  for (const ch of Object.keys(DESKTOP_IPC_INVOKE_CHANNELS)) {
    if (!mainHandles.has(ch)) {
      violations.push(`Declared invoke channel missing ipcMain.handle in main.ts: "${ch}"`);
    }
  }

  for (const ch of mainOns) {
    if (!hasOwn(DESKTOP_IPC_SEND_CHANNELS, ch)) {
      violations.push(`Undeclared ipcMain.on channel in main.ts: "${ch}"`);
    }
  }
  for (const ch of Object.keys(DESKTOP_IPC_SEND_CHANNELS)) {
    if (!mainOns.has(ch)) {
      violations.push(`Declared one-way send channel missing ipcMain.on in main.ts: "${ch}"`);
    }
  }

  for (const ev of mainPushes) {
    if (!hasOwn(DESKTOP_IPC_PUSH_EVENTS, ev)) {
      violations.push(`Undeclared main->renderer push event in main.ts: "${ev}"`);
    }
  }
  for (const ev of Object.keys(DESKTOP_IPC_PUSH_EVENTS)) {
    if (!mainPushes.has(ev)) {
      violations.push(`Declared push event never emitted in main.ts: "${ev}"`);
    }
  }

  for (const preload of preloads) {
    if (preload.scope === "cloud" && preload.exposesMainWorld) {
      violations.push(`Zero-privilege violation: cloud preload must never call contextBridge.exposeInMainWorld`);
    }
    for (const ch of preload.invokeChannels) {
      if (!hasOwn(DESKTOP_IPC_INVOKE_CHANNELS, ch)) {
        violations.push(`Preload (${preload.scope}) invokes undeclared channel: "${ch}"`);
        continue;
      }
      const allowed: readonly IpcPreloadScope[] = DESKTOP_IPC_INVOKE_CHANNELS[ch].scopes;
      if (!allowed.includes(preload.scope)) {
        violations.push(
          `Privilege boundary violation: preload (${preload.scope}) invokes "${ch}" (allowed: ${allowed.join(", ")})`,
        );
      }
    }
    for (const ch of preload.sendChannels) {
      if (!hasOwn(DESKTOP_IPC_SEND_CHANNELS, ch)) {
        violations.push(`Preload (${preload.scope}) sends undeclared channel: "${ch}"`);
        continue;
      }
      const allowed: readonly IpcPreloadScope[] = DESKTOP_IPC_SEND_CHANNELS[ch].scopes;
      if (!allowed.includes(preload.scope)) {
        violations.push(
          `Privilege boundary violation: preload (${preload.scope}) sends "${ch}" (allowed: ${allowed.join(", ")})`,
        );
      }
    }
    for (const ev of preload.listenEvents) {
      if (!hasOwn(DESKTOP_IPC_PUSH_EVENTS, ev)) {
        violations.push(`Preload (${preload.scope}) listens to undeclared push event: "${ev}"`);
        continue;
      }
      const allowed: readonly IpcPreloadScope[] = DESKTOP_IPC_PUSH_EVENTS[ev].scopes;
      if (!allowed.includes(preload.scope)) {
        violations.push(
          `Privilege boundary violation: preload (${preload.scope}) listens to "${ev}" (allowed: ${allowed.join(", ")})`,
        );
      }
    }
  }

  return { ok: violations.length === 0, violations };
}
