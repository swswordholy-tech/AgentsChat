/**
 * Desktop Headless / Hidden-Window Golden Smoke Runner.
 *
 * Absorbed from Orca's `@golden` DOM-geometry verification discipline &
 * zero-focus-stealing background activation checks:
 * - Zero runtime `"electron"` imports (operates over minimal structural host hooks).
 * - Verifies live hidden-window invariant (`isVisible() === false` throughout smoke),
 *   Cloud-only fresh-startup defaults, real DOM bounding-box geometry (`width > 0`,
 *   `height > 0`), Preferences & Find-in-Page views, LocalMiniServer opt-in + modal
 *   geometry, two-way Shell <-> Local theme round-trip, and zero console/CSP errors.
 */

export interface SmokeWebContentsLike {
  executeJavaScript(code: string, userGesture?: boolean): Promise<any>;
}

export interface SmokeLocalServerStatus {
  readonly running: boolean;
  readonly httpUrl: string;
}

export interface SmokeHostContext {
  readonly electronVersion: string;
  readonly smokeRendererErrors: readonly string[];
  hasLocalServerStarted(): boolean;
  isMainWindowVisible(): boolean;
  isSettingsWindowVisible(): boolean;
  getMainWebContents(): SmokeWebContentsLike | null;
  getSettingsWebContents(): SmokeWebContentsLike | null;
  getFindWebContents(): SmokeWebContentsLike | null;
  getLocalWebContents(): SmokeWebContentsLike | null;
  openSettingsWindow(): Promise<void>;
  openFindBar(): boolean;
  closeFindBar(opts: { restoreFocus: boolean }): boolean;
  enableLocalWorkspace(): Promise<SmokeLocalServerStatus | null>;
  switchWorkspace(target: "cloud" | "local"): Promise<void>;
}

export interface SmokeGeometryBox {
  readonly width: number;
  readonly height: number;
  readonly top?: number;
  readonly left?: number;
}

export function isNonZeroBox(box: SmokeGeometryBox | null | undefined, minW = 1, minH = 1): boolean {
  return Boolean(
    box &&
      typeof box.width === "number" &&
      typeof box.height === "number" &&
      Number.isFinite(box.width) &&
      Number.isFinite(box.height) &&
      box.width >= minW &&
      box.height >= minH,
  );
}

export async function runDesktopSmokeAudit(host: SmokeHostContext): Promise<string> {
  // 0. Live M2 zero-focus-stealing verification: main window must stay hidden in smoke mode
  if (host.isMainWindowVisible()) {
    throw new Error("Hidden-window invariant violated: mainWindow became visible during background smoke launch");
  }

  // 1. Verify Cloud-only default on fresh startup + real Shell rail DOM geometry
  const startedLocalByDefault = host.hasLocalServerStarted();
  const defaultShellProbe = await host.getMainWebContents()?.executeJavaScript(
    `(async () => {
      const box = (id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height, top: r.top, left: r.left };
      };
      const st = await window.agentschatShell?.getState?.();
      return {
        hasShellBridge: Boolean(window.agentschatShell),
        hasForceReloadBridge: typeof window.agentschatShell?.forceReloadActiveView === "function",
        hasAudioMuteBridge: typeof window.agentschatShell?.setAudioMuted === "function",
        showLocalWorkspace: Boolean(st?.settings?.showLocalWorkspace),
        running: Boolean(st?.localServer?.running),
        localBtnHidden: Boolean(document.getElementById("btn-local")?.hidden),
        portBadgeHidden: Boolean(document.getElementById("local-port-badge")?.hidden),
        powerBtnHidden: Boolean(document.getElementById("btn-power")?.hidden),
        audioMutedChipHidden:
          Boolean(document.getElementById("btn-audio-muted")?.hidden) &&
          getComputedStyle(document.getElementById("btn-audio-muted")).display === "none",
        hasSettingsBtn: Boolean(document.getElementById("btn-shell-settings")),
        hasUnreadBadge: Boolean(document.getElementById("local-unread-badge")),
        hasCloudUnreadBadge: Boolean(document.getElementById("cloud-unread-badge")),
        cloudBtnBox: box("btn-cloud"),
        settingsBtnBox: box("btn-shell-settings"),
        localBtnBox: box("btn-local"),
      };
    })()`,
    true,
  );
  if (
    startedLocalByDefault ||
    !defaultShellProbe?.hasShellBridge ||
    !defaultShellProbe?.hasForceReloadBridge ||
    !defaultShellProbe?.hasAudioMuteBridge ||
    defaultShellProbe?.showLocalWorkspace ||
    defaultShellProbe?.running ||
    !defaultShellProbe?.localBtnHidden ||
    !defaultShellProbe?.portBadgeHidden ||
    !defaultShellProbe?.powerBtnHidden ||
    !defaultShellProbe?.audioMutedChipHidden ||
    !defaultShellProbe?.hasSettingsBtn ||
    !defaultShellProbe?.hasUnreadBadge ||
    !defaultShellProbe?.hasCloudUnreadBadge ||
    !isNonZeroBox(defaultShellProbe?.cloudBtnBox, 20, 20) ||
    !isNonZeroBox(defaultShellProbe?.settingsBtnBox, 20, 20) ||
    (defaultShellProbe?.localBtnBox?.width ?? 1) !== 0
  ) {
    throw new Error(`Cloud-only default smoke check failed: ${JSON.stringify(defaultShellProbe)}`);
  }

  // 2. Open Preferences window (still hidden!) and verify default state + control geometry
  await host.openSettingsWindow();
  if (host.isSettingsWindowVisible()) {
    throw new Error("Hidden-window invariant violated: settingsWindow became visible during background smoke launch");
  }
  const settingsProbe = await host.getSettingsWebContents()?.executeJavaScript(
    `(async () => {
      const box = (id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height };
      };
      const st = await window.agentschatSettings?.getState?.();
      return {
        hasSettingsBridge: Boolean(window.agentschatSettings),
        showLocalChecked: Boolean(document.getElementById("pref-show-local")?.checked),
        advancedHidden: Boolean(document.getElementById("local-advanced-panel")?.hidden),
        hasZoomControl: Boolean(document.getElementById("btn-zoom-value")),
        hasMuteAudioToggle: Boolean(document.getElementById("pref-mute-audio")),
        hasCopyDiagBtn: Boolean(document.getElementById("btn-copy-diag")),
        hasSettingsPath: Boolean(st?.settingsFilePath),
        zoomBtnBox: box("btn-zoom-value"),
        copyDiagBox: box("btn-copy-diag"),
      };
    })()`,
    true,
  );
  if (
    !settingsProbe?.hasSettingsBridge ||
    settingsProbe?.showLocalChecked ||
    !settingsProbe?.advancedHidden ||
    !settingsProbe?.hasZoomControl ||
    !settingsProbe?.hasMuteAudioToggle ||
    !settingsProbe?.hasCopyDiagBtn ||
    !settingsProbe?.hasSettingsPath ||
    !isNonZeroBox(settingsProbe?.zoomBtnBox, 16, 16) ||
    !isNonZeroBox(settingsProbe?.copyDiagBox, 24, 16)
  ) {
    throw new Error(`Settings window smoke check failed: ${JSON.stringify(settingsProbe)}`);
  }

  // 2b. Verify floating Find-in-Page WebContentsView opens, exposes scoped bridge + input geometry, and closes cleanly
  const openedFind = host.openFindBar();
  const findProbe = await host.getFindWebContents()?.executeJavaScript(
    `(() => {
      const input = document.getElementById("find-input");
      const r = input ? input.getBoundingClientRect() : null;
      return {
        hasFindBridge: Boolean(window.agentschatFind),
        hasInput: Boolean(input),
        inputBox: r ? { width: r.width, height: r.height } : null,
        hasClear: Boolean(document.getElementById("btn-clear")),
        clearHiddenByDefault:
          Boolean(document.getElementById("btn-clear")?.hidden) &&
          getComputedStyle(document.getElementById("btn-clear")).display === "none",
        hasCaseToggle: Boolean(document.getElementById("btn-case")),
        hasPrevNext: Boolean(document.getElementById("btn-prev") && document.getElementById("btn-next")),
        hasClose: Boolean(document.getElementById("btn-close")),
      };
    })()`,
    true,
  );
  const closedFind = host.closeFindBar({ restoreFocus: false });
  if (
    !openedFind ||
    !closedFind ||
    !findProbe?.hasFindBridge ||
    !findProbe?.hasInput ||
    !isNonZeroBox(findProbe?.inputBox, 60, 16) ||
    !findProbe?.hasClear ||
    !findProbe?.clearHiddenByDefault ||
    !findProbe?.hasCaseToggle ||
    !findProbe?.hasPrevNext ||
    !findProbe?.hasClose
  ) {
    throw new Error(`Find bar smoke check failed: ${JSON.stringify(findProbe)}`);
  }

  // 3. Opt-in to Local Workspace, switch active view to Local, and verify LocalMiniServer + Rail + DOM/modal geometry
  const st = await host.enableLocalWorkspace();
  if (!st || !st.running) {
    throw new Error("LocalMiniServer failed to start after enabling showLocalWorkspace");
  }
  await host.switchWorkspace("local");
  const healthRes = await fetch(`${st.httpUrl}/health`);
  const health = (await healthRes.json()) as any;
  const enabledShellProbe = await host.getMainWebContents()?.executeJavaScript(
    `(async () => {
      await new Promise((r) => setTimeout(r, 80));
      const box = (id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height };
      };
      const st = await window.agentschatShell?.getState?.();
      return {
        showLocalWorkspace: Boolean(st?.settings?.showLocalWorkspace),
        running: Boolean(st?.localServer?.running),
        localBtnVisible: !document.getElementById("btn-local")?.hidden,
        localBtnBox: box("btn-local"),
        portBadgeVisible: !document.getElementById("local-port-badge")?.hidden,
        powerBtnVisible: !document.getElementById("btn-power")?.hidden,
      };
    })()`,
    true,
  );
  const localProbe = await host.getLocalWebContents()?.executeJavaScript(
    `(async () => {
      const box = (id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { width: r.width, height: r.height };
      };
      const st = await window.agentschatLocalBridge?.getServerStatus?.();
      const requiredIds = [
        "btn-copy-mcp", "btn-local-settings", "btn-register-agent",
        "search-input", "btn-export-md", "msg-input",
        "connect-dialog", "settings-dialog", "registered-dialog"
      ];
      const missingIds = requiredIds.filter((id) => !document.getElementById(id));
      const msgInputBox = box("msg-input");
      const searchInputBox = box("search-input");
      document.getElementById("btn-copy-mcp")?.click();
      await new Promise((r) => setTimeout(r, 80));
      const connectOpen = Boolean(document.getElementById("connect-dialog")?.open);
      const connectDialogBox = box("connect-dialog");
      const snippetText = document.getElementById("mcp-snippet-box")?.textContent || "";
      document.getElementById("btn-close-connect")?.click();
      return {
        title: document.title,
        hasLocalBridge: Boolean(window.agentschatLocalBridge),
        ipcOk: Boolean(st?.ok && st?.status?.running),
        missingIds,
        msgInputBox,
        searchInputBox,
        connectOpen,
        connectDialogBox,
        hasClaudeSnippet: snippetText.includes("claude mcp add agentschat-local"),
      };
    })()`,
    true,
  );

  // 4. Verify live two-way Theme Sync round-trip (Shell -> Local view)
  const themeSyncProbe = await (async () => {
    await host.getMainWebContents()?.executeJavaScript(
      `(async () => { await window.agentschatShell?.setTheme?.("dark"); await new Promise((r) => setTimeout(r, 60)); })()`,
      true,
    );
    const darkShell = await host.getMainWebContents()?.executeJavaScript(`document.body.classList.contains("dark")`, true);
    const darkLocal = await host.getLocalWebContents()?.executeJavaScript(
      `document.documentElement.classList.contains("dark")`,
      true,
    );
    await host.getMainWebContents()?.executeJavaScript(
      `(async () => { await window.agentschatShell?.setTheme?.("light"); await new Promise((r) => setTimeout(r, 60)); })()`,
      true,
    );
    const lightShell = await host.getMainWebContents()?.executeJavaScript(`!document.body.classList.contains("dark")`, true);
    const lightLocal = await host.getLocalWebContents()?.executeJavaScript(
      `!document.documentElement.classList.contains("dark")`,
      true,
    );
    return { darkShell: Boolean(darkShell), darkLocal: Boolean(darkLocal), lightShell: Boolean(lightShell), lightLocal: Boolean(lightLocal) };
  })();

  if (
    host.isMainWindowVisible() ||
    healthRes.status !== 200 ||
    health?.mode !== "desktop_local_minimal" ||
    !enabledShellProbe?.showLocalWorkspace ||
    !enabledShellProbe?.running ||
    !enabledShellProbe?.localBtnVisible ||
    !isNonZeroBox(enabledShellProbe?.localBtnBox, 20, 20) ||
    !enabledShellProbe?.portBadgeVisible ||
    !enabledShellProbe?.powerBtnVisible ||
    localProbe?.title !== "AgentsChat Local Server" ||
    !localProbe?.hasLocalBridge ||
    !localProbe?.ipcOk ||
    (localProbe?.missingIds?.length ?? 1) > 0 ||
    !isNonZeroBox(localProbe?.msgInputBox, 80, 20) ||
    !isNonZeroBox(localProbe?.searchInputBox, 60, 16) ||
    !localProbe?.connectOpen ||
    !isNonZeroBox(localProbe?.connectDialogBox, 120, 80) ||
    !localProbe?.hasClaudeSnippet ||
    !themeSyncProbe.darkShell ||
    !themeSyncProbe.darkLocal ||
    !themeSyncProbe.lightShell ||
    !themeSyncProbe.lightLocal ||
    host.smokeRendererErrors.length > 0
  ) {
    throw new Error(
      `Smoke audit failed: shell=${JSON.stringify(enabledShellProbe)} local=${JSON.stringify(localProbe)} theme=${JSON.stringify(themeSyncProbe)} errors=${JSON.stringify(host.smokeRendererErrors)}`,
    );
  }

  return `[desktop-smoke] OK: Electron ${host.electronVersion}, hidden-window + DOM geometry + theme sync + Preferences + Find + LocalMiniServer=${st.httpUrl} verified (0 console/CSP errors)`;
}
