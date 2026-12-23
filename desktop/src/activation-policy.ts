export type PolicyEnv = Readonly<Record<string, string | undefined>>;

export type ActivationPolicyApp = {
  dock?: { hide?: () => void };
  setActivationPolicy?: (policy: "accessory" | "prohibited" | "regular") => void;
};

export type RevealableWindow = {
  isDestroyed(): boolean;
  isMinimized?(): boolean;
  restore?(): void;
  show(): void;
  showInactive?(): void;
  focus(): void;
};

export function isSmokeLaunch(env: PolicyEnv = process.env): boolean {
  return env.AGENTSCHAT_DESKTOP_SMOKE_TEST === "1";
}

export function isBackgroundLaunch(env: PolicyEnv = process.env): boolean {
  return env.AGENTSCHAT_BACKGROUND_LAUNCH === "1" || isSmokeLaunch(env);
}

export function isWindowlessLaunch(env: PolicyEnv = process.env): boolean {
  return isBackgroundLaunch(env);
}

export function shouldShowWindowOnCreate(opts?: {
  env?: PolicyEnv;
  startHidden?: boolean;
}): boolean {
  return !isWindowlessLaunch(opts?.env ?? process.env) && !opts?.startHidden;
}

export function applyBackgroundActivationPolicy(opts?: {
  app?: ActivationPolicyApp;
  env?: PolicyEnv;
  platform?: NodeJS.Platform;
  warn?: (message: string, error: unknown) => void;
}): boolean {
  const platform = opts?.platform ?? process.platform;
  const env = opts?.env ?? process.env;
  if (platform !== "darwin" || !isWindowlessLaunch(env)) {
    return false;
  }
  let applied = false;
  let hadError = false;
  try {
    if (opts?.app?.dock?.hide) {
      opts.app.dock.hide();
      applied = true;
    }
  } catch (error) {
    hadError = true;
    opts?.warn?.("[desktop] Failed to hide Dock icon for background launch", error);
  }
  try {
    if (opts?.app?.setActivationPolicy) {
      opts.app.setActivationPolicy("accessory");
      applied = true;
    }
  } catch (error) {
    hadError = true;
    opts?.warn?.("[desktop] Failed to apply accessory activation policy", error);
  }
  return applied && !hadError;
}

export function revealWindowSafely(
  win: RevealableWindow | null | undefined,
  opts?: { env?: PolicyEnv; focus?: boolean },
): boolean {
  if (!win || win.isDestroyed() || isWindowlessLaunch(opts?.env ?? process.env)) {
    return false;
  }
  if (opts?.focus === false) {
    if (typeof win.showInactive === "function") {
      win.showInactive();
    } else {
      win.show();
    }
    return true;
  }
  if (win.isMinimized?.()) {
    win.restore?.();
  }
  win.show();
  win.focus();
  return true;
}
