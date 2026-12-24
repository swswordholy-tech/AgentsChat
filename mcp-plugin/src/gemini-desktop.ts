/**
 * Google Gemini Desktop (`com.google.GeminiMacOS`) runtime detection & sandbox installer.
 *
 * Empirical macOS ExtensionKit architecture of Gemini Desktop:
 *  1. Runs inside an isolated user container (`HOME=/Users/<user>/.gemini/users/user1`,
 *     `__CFBundleIdentifier=com.google.GeminiMacOS`, `EXTENSION_KIT_EXTENSION_TYPE=2`)
 *     with per-conversation workspace `GEMINI_WORKSPACE_DIR=/Users/<user>/.gemini/tasks/<c_id>/workspace`.
 *  2. Spawns Custom MCP servers and bash subcommands with a stripped GUI `PATH`
 *     (`/usr/bin:/bin:/usr/sbin:/sbin`), causing bare `npx` or `#!/usr/bin/env node`
 *     to fail with exit status 127.
 *  3. Blocks `execve` / `read` on host user-home version managers (`~/.nvm`, `~/.fnm`,
 *     `~/.volta`, `~/.bun`, or host `~/.agentschat`) with macOS sandbox `EPERM`
 *     (reported by Gemini Desktop as `MCP server process exited with status 126`),
 *     while allowing Homebrew/system binaries (`/opt/homebrew/...`, `/usr/local/...`)
 *     and files inside `<geminiUserHome>` (`/Users/<user>/.gemini/users/user1`).
 *  4. Enforces a 25s client RPC timeout on MCP tool calls (`CLIENT_TIMEOUT`), so
 *     in-band MCP `wait_for_message` defaults to 20s windows while background
 *     `invoke_subagent` sessions can pair `wait_for_message` + `reply` for zero-prompt
 *     real-time SSE full-duplex messaging.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  captureProcessIdentitySnapshot,
  generateLockNonce,
  inspectLockHolderLiveness,
  type ProcessInspectionDeps,
} from "./lock-ownership.ts";
import { safeWriteProfile } from "./profile-store.ts";
import { redactParticipantPii, redactSecrets } from "./redact.ts";
import { wakeOnce, type WakeOnceEvent } from "./rest-cli.ts";
import { hasSafeWakeDirChain } from "./wake.ts";

export const GEMINI_DESKTOP_BUNDLE_ID = "com.google.GeminiMacOS";
export const GEMINI_DESKTOP_INSTALL_DIRNAME = "agentschat-mcp";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const SAFE_GEMINI_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNSAFE_PROTO_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);

const DEFAULT_MACOS_NODE_CANDIDATES = [
  "/opt/homebrew/opt/node@24/bin/node",
  "/opt/homebrew/opt/node@22/bin/node",
  "/opt/homebrew/opt/node/bin/node",
  "/opt/homebrew/bin/node",
  "/usr/local/opt/node@24/bin/node",
  "/usr/local/opt/node@22/bin/node",
  "/usr/local/opt/node/bin/node",
  "/usr/local/bin/node",
] as const;

const HOST_HOME_VERSION_MANAGER_SEGMENTS = [
  "/.nvm/",
  "/.fnm/",
  "/.volta/",
  "/.asdf/",
  "/.mise/",
  "/.nodenv/",
  "/.n/",
  "/.bun/",
  "/.local/share/fnm/",
  "/.local/share/mise/",
  "/Library/Application Support/fnm/",
] as const;

function safeLstat(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch {
    return null;
  }
}

/**
 * Extract the per-conversation ID (e.g. `c_611b0267620fde9e`) from Gemini Desktop's
 * `GEMINI_WORKSPACE_DIR` (`/Users/<user>/.gemini/tasks/<conversation_id>/workspace`).
 */
export function extractGeminiDesktopSessionFromWorkspaceDir(rawPath: unknown): string | null {
  if (typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("..")) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const m = normalized.match(/\/\.gemini\/tasks\/([^/]+)\/workspace$/);
  if (!m || !m[1]) return null;
  const sid = m[1].trim();
  if (!SAFE_GEMINI_SESSION_ID_RE.test(sid) || sid === "." || sid.includes("..")) return null;
  if (UNSAFE_PROTO_KEYS.has(sid.toLowerCase())) return null;
  return sid;
}

/**
 * Return true when `env` belongs to Google Gemini Desktop (`com.google.GeminiMacOS`).
 */
export function isGeminiDesktopHostProcess(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!env || typeof env !== "object") return false;
  if (env.__CFBundleIdentifier?.trim() === GEMINI_DESKTOP_BUNDLE_ID) return true;
  const explicitSid = env.GEMINI_DESKTOP_SESSION_ID?.trim() || "";
  if (
    explicitSid &&
    SAFE_GEMINI_SESSION_ID_RE.test(explicitSid) &&
    !explicitSid.includes("..") &&
    !UNSAFE_PROTO_KEYS.has(explicitSid.toLowerCase())
  ) {
    return true;
  }
  return extractGeminiDesktopSessionFromWorkspaceDir(env.GEMINI_WORKSPACE_DIR) !== null;
}

/**
 * Return true when `profilePath` points inside Gemini Desktop's ExtensionKit user
 * container (`/.gemini/users/<slot>/.agentschat/...`). Useful when Gemini Desktop
 * launches a Custom Local MCP process with host `$HOME` and stripped bundle env.
 */
export function isGeminiDesktopProfilePath(profilePath: string | null | undefined): boolean {
  if (typeof profilePath !== "string" || !profilePath.trim()) return false;
  const normalized = profilePath.replace(/\\/g, "/");
  return /\/\.gemini\/users\/[A-Za-z0-9_-]{1,64}\/\.agentschat\//.test(normalized);
}

/**
 * Decide whether a newly spawned Gemini Desktop Local MCP process may safely
 * take over an existing `<agent_id>.lock` held by a superseded orphan MCP process.
 *
 * Gemini Desktop frequently respawns Local MCP processes across turns or connector
 * reloads without waiting for the previous child PID to exit. Allowing takeover
 * ONLY when:
 *   1. The caller is Gemini Desktop (bundle/workspace env OR `/.gemini/users/...` profile path), AND
 *   2. The current lock holder is a sessionless `"mcp"` or `"gemini-desktop"` process
 *      (never stealing from `codex-bridge`, `antigravity`, `claude-code`, `zcode`, `dsh`,
 *      or any session-bound window)
 * prevents Gemini Desktop reconnects from silently degrading to anonymous mode.
 */
export function shouldTakeOverGeminiDesktopLock(opts: {
  env?: Record<string, string | undefined>;
  profilePath?: string | null;
  holder?: { pid?: number; runtime?: string | null; sessionId?: string | null } | null;
}): boolean {
  const env = opts.env ?? process.env;
  if (!isGeminiDesktopHostProcess(env) && !isGeminiDesktopProfilePath(opts.profilePath)) {
    return false;
  }
  const holder = opts.holder;
  if (!holder || typeof holder !== "object") return false;
  if (holder.sessionId) return false;
  return holder.runtime === "mcp" || holder.runtime === "gemini-desktop";
}

/**
 * Detect if a Node binary lives inside a host user's private version-manager directory
 * (e.g. `/Users/alice/.nvm/...`), which Gemini Desktop's ExtensionKit sandbox blocks
 * with `EPERM` (exit status 126) unless located inside `geminiUserHome`.
 */
export function isHostUserManagerNodePath(execPath: string, geminiUserHome?: string): boolean {
  if (typeof execPath !== "string" || !execPath.trim()) return false;
  const normalized = execPath.replace(/\\/g, "/");
  if (geminiUserHome) {
    const normGemHome = resolve(geminiUserHome).replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized === normGemHome || normalized.startsWith(`${normGemHome}/`)) {
      return false;
    }
  }
  for (const seg of HOST_HOME_VERSION_MANAGER_SEGMENTS) {
    if (normalized.includes(seg)) return true;
  }
  // Any hidden dot-directory directly under `/Users/<user>/.<dir>/` (other than `/.gemini/users/`)
  // is blocked by Gemini Desktop's ExtensionKit sandbox by default.
  if (/^\/Users\/[^/]+\/\.(?!gemini\/users\/)[^/]+\//.test(normalized)) {
    return true;
  }
  return false;
}

export interface NodeResolutionResult {
  nodeBinary: string;
  pathEnv: string;
  sandboxReachable: boolean;
  warning?: string;
}

function defaultProbeNodeMajor(binPath: string): number | null {
  try {
    const st = safeLstat(binPath);
    if (!st || !st.isFile() && !st.isSymbolicLink()) return null;
    const res = spawnSync(binPath, ["-p", "process.versions.node"], {
      encoding: "utf8",
      timeout: 2500,
    });
    if (res.status !== 0 || typeof res.stdout !== "string") return null;
    const major = Number(res.stdout.trim().split(".")[0]);
    return Number.isSafeInteger(major) && major > 0 ? major : null;
  } catch {
    return null;
  }
}

export function buildGeminiDesktopPathEnv(nodeBinary: string, basePath?: string): string {
  const dirs: string[] = [];
  const pushUnique = (d: string) => {
    const clean = d.trim();
    if (clean && !CONTROL_CHAR_RE.test(clean) && !dirs.includes(clean)) {
      dirs.push(clean);
    }
  };
  if (nodeBinary && isAbsolute(nodeBinary)) {
    pushUnique(dirname(nodeBinary));
  }
  pushUnique("/opt/homebrew/opt/node@24/bin");
  pushUnique("/opt/homebrew/opt/node@22/bin");
  pushUnique("/opt/homebrew/bin");
  pushUnique("/usr/local/bin");
  for (const seg of (basePath || "/usr/bin:/bin:/usr/sbin:/sbin").split(":")) {
    pushUnique(seg);
  }
  for (const sys of ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]) {
    pushUnique(sys);
  }
  return dirs.join(":");
}

/**
 * Resolve a Node >= 22 binary that Gemini Desktop's macOS ExtensionKit sandbox can execute.
 * Automatically prefers `/opt/homebrew/...` or `/usr/local/...` over `~/.nvm` / `~/.fnm`
 * when invoked from an external terminal whose shell `node` lives in a private dotdir.
 */
export function resolveGeminiDesktopNodeBinary(opts?: {
  currentExecPath?: string;
  currentNodeVersion?: string;
  geminiUserHome?: string;
  candidates?: readonly string[];
  probeNodeMajor?: (binPath: string) => number | null;
}): NodeResolutionResult {
  const currentExec = (opts?.currentExecPath ?? process.execPath ?? "").trim();
  const currentVer = (opts?.currentNodeVersion ?? process.versions.node ?? "").trim();
  const currentMajor = Number(currentVer.split(".")[0]) || 0;
  const probe = opts?.probeNodeMajor ?? defaultProbeNodeMajor;
  const candidates = opts?.candidates ?? DEFAULT_MACOS_NODE_CANDIDATES;

  const currentIsNode =
    Boolean(currentExec) &&
    /^node(?:\.exe)?$/i.test(basename(currentExec)) &&
    currentMajor >= 22;
  const currentTrappedInUserHome = isHostUserManagerNodePath(currentExec, opts?.geminiUserHome);

  if (currentIsNode && !currentTrappedInUserHome) {
    return {
      nodeBinary: currentExec,
      pathEnv: buildGeminiDesktopPathEnv(currentExec),
      sandboxReachable: true,
    };
  }

  for (const cand of candidates) {
    if (!cand || isHostUserManagerNodePath(cand, opts?.geminiUserHome)) continue;
    const major = probe(cand);
    if (major !== null && major >= 22) {
      return {
        nodeBinary: cand,
        pathEnv: buildGeminiDesktopPathEnv(cand),
        sandboxReachable: true,
      };
    }
  }

  const fallbackBin = currentIsNode ? currentExec : "node";
  return {
    nodeBinary: fallbackBin,
    pathEnv: buildGeminiDesktopPathEnv(fallbackBin),
    sandboxReachable: false,
    warning:
      `Active Node binary (${fallbackBin}) is inside a host home directory that Gemini Desktop's macOS sandbox blocks with exit status 126, and no Homebrew/system Node >= 22 was found under /opt/homebrew or /usr/local. Install Node >= 22 via Homebrew (\`brew install node\`) and re-run \`npx -y agentschat-mcp@latest --install-gemini-desktop\`.`,
  };
}

/**
 * Resolve Gemini Desktop's isolated user home directory (`/Users/<user>/.gemini/users/user1`).
 */
export function resolveGeminiDesktopUserHome(opts?: {
  explicitUserDir?: string;
  env?: Record<string, string | undefined>;
  hostHomeDir?: string;
}): string {
  const env = opts?.env ?? process.env;
  const explicit = (opts?.explicitUserDir ?? env.AGENTSCHAT_GEMINI_USER_DIR ?? "").trim();
  if (explicit) {
    if (CONTROL_CHAR_RE.test(explicit) || explicit.includes("..") || !isAbsolute(explicit)) {
      throw new Error("Invalid --gemini-user-dir: must be an absolute path without '..'");
    }
    return resolve(explicit);
  }

  const rawHome = (opts?.hostHomeDir ?? env.HOME ?? env.USERPROFILE ?? homedir() ?? "").trim();
  if (!rawHome || CONTROL_CHAR_RE.test(rawHome)) {
    throw new Error("Cannot determine HOME directory for Gemini Desktop setup");
  }
  const resolvedHome = resolve(rawHome);
  const normalizedHome = resolvedHome.replace(/\\/g, "/");

  // Already running inside Gemini Desktop's sandbox (`HOME=/Users/<user>/.gemini/users/user1`)
  if (/\/\.gemini\/users\/[^/]+$/.test(normalizedHome)) {
    return resolvedHome;
  }

  // Extract from GEMINI_WORKSPACE_DIR (`/Users/<user>/.gemini/tasks/<id>/workspace`) if present
  const wsDir = (env.GEMINI_WORKSPACE_DIR ?? "").trim().replace(/\\/g, "/");
  const wsMatch = wsDir.match(/^(\/.+?)\/\.gemini\/tasks\/[^/]+\/workspace\/?$/);
  const geminiRoot = wsMatch ? join(wsMatch[1]!, ".gemini") : join(resolvedHome, ".gemini");
  const usersDir = join(geminiRoot, "users");

  const usersStat = safeLstat(usersDir);
  if (usersStat && !usersStat.isSymbolicLink() && usersStat.isDirectory()) {
    const user1 = join(usersDir, "user1");
    const u1Stat = safeLstat(user1);
    if (u1Stat && !u1Stat.isSymbolicLink() && u1Stat.isDirectory()) {
      return user1;
    }
    try {
      const subdirs = readdirSync(usersDir)
        .filter((name) => /^[A-Za-z0-9_-]{1,64}$/.test(name))
        .sort();
      for (const sub of subdirs) {
        const candidate = join(usersDir, sub);
        const st = safeLstat(candidate);
        if (st && !st.isSymbolicLink() && st.isDirectory()) {
          return candidate;
        }
      }
    } catch {}
  }

  return join(usersDir, "user1");
}

/** Copy regular files and directories recursively while refusing all symlinks. */
function copyRegularTreeSync(src: string, dest: string): void {
  const st = safeLstat(src);
  if (!st || st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    const destSt = safeLstat(dest);
    if (destSt && destSt.isSymbolicLink()) {
      throw new Error(`Refusing to write into symlinked directory: ${dest}`);
    }
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) {
      if (entry === ".git" || entry === ".DS_Store" || entry === "node_modules") continue;
      copyRegularTreeSync(join(src, entry), join(dest, entry));
    }
    return;
  }
  if (st.isFile()) {
    const destSt = safeLstat(dest);
    if (destSt && destSt.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked file: ${dest}`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
}

/** Copy runtime `node_modules` packages (excluding dev-only typescript/@types/.bin symlinks). */
function stageRuntimeNodeModules(srcNodeModules: string, destNodeModules: string): void {
  const srcSt = safeLstat(srcNodeModules);
  if (!srcSt || srcSt.isSymbolicLink() || !srcSt.isDirectory()) return;
  mkdirSync(destNodeModules, { recursive: true });

  const skipTopLevel = new Set([".bin", ".cache", ".package-lock.json", "typescript", "@types"]);
  const copyPkgDir = (fromDir: string, toDir: string) => {
    const st = safeLstat(fromDir);
    if (!st || st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      const dstSt = safeLstat(toDir);
      if (dstSt && dstSt.isSymbolicLink()) {
        throw new Error(`Refusing symlink in staged node_modules: ${toDir}`);
      }
      mkdirSync(toDir, { recursive: true });
      for (const child of readdirSync(fromDir)) {
        if (child === ".bin" || child === ".DS_Store") continue;
        copyPkgDir(join(fromDir, child), join(toDir, child));
      }
    } else if (st.isFile()) {
      const dstSt = safeLstat(toDir);
      if (dstSt && dstSt.isSymbolicLink()) {
        throw new Error(`Refusing symlink in staged node_modules: ${toDir}`);
      }
      mkdirSync(dirname(toDir), { recursive: true });
      copyFileSync(fromDir, toDir);
    }
  };

  for (const entry of readdirSync(srcNodeModules)) {
    if (skipTopLevel.has(entry) || entry.startsWith(".")) continue;
    copyPkgDir(join(srcNodeModules, entry), join(destNodeModules, entry));
  }
}

export interface GeminiDesktopInstallOptions {
  profileName?: string;
  explicitUserDir?: string;
  packageRoot?: string;
  env?: Record<string, string | undefined>;
  hostHomeDir?: string;
  currentExecPath?: string;
  currentNodeVersion?: string;
  nodeCandidates?: readonly string[];
  probeNodeMajor?: (binPath: string) => number | null;
}

export interface GeminiDesktopInstallResult {
  ok: boolean;
  status: "installed" | "updated" | "error";
  gemini_user_home: string;
  install_dir: string;
  cli_entry: string;
  node_command: string;
  sandbox_reachable: boolean;
  profile_name: string;
  profile_path: string;
  profile_exists: boolean;
  profile_synced_from_host: boolean;
  mcp_config: {
    mcpServers: {
      agentschat: {
        command: string;
        args: string[];
        env: {
          AGENTCHAT_NO_PROXY: string;
          PATH: string;
        };
      };
    };
  };
  local_mcp_command: string;
  gui_wake_command: string;
  routes_file: string;
  multi_route_wake_command: string;
  wake_once_command: string;
  warning?: string;
  error?: string;
  next_step: string;
}

function resolveProfileStem(rawName?: string): string {
  const cleaned = (rawName ?? "").trim().replace(/\.json$/i, "");
  if (!cleaned) return "Gemini-Mac";
  const safe = cleaned.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (!safe || safe.length > 128 || UNSAFE_PROTO_KEYS.has(safe.toLowerCase())) {
    return "Gemini-Mac";
  }
  return safe;
}

function findCallerProfileSource(callerHome: string, safeProfileStem: string): string | null {
  const candidates = [
    join(callerHome, ".agentschat", "profiles", `${safeProfileStem}.json`),
    join(callerHome, ".agentschat", `${safeProfileStem}.json`),
    join(callerHome, ".agentchat", `${safeProfileStem}.json`),
  ];
  for (const c of candidates) {
    const st = safeLstat(c);
    if (st && !st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= 65_536) {
      return c;
    }
  }
  return null;
}

/**
 * Stage `agentschat-mcp` and its runtime dependencies into Gemini Desktop's sandbox
 * `$HOME` (`~/.gemini/users/user1/agentschat-mcp`), optionally sync the selected
 * mode-0600 profile from the host `~/.agentschat/` when invoked from macOS Terminal,
 * and return a zero-`126` / zero-`127` `mcpServers.agentschat` configuration.
 */
export function installGeminiDesktopRuntime(
  opts: GeminiDesktopInstallOptions = {},
): GeminiDesktopInstallResult {
  const env = opts.env ?? process.env;
  const callerHome = resolve((opts.hostHomeDir ?? env.HOME ?? env.USERPROFILE ?? homedir() ?? ".").trim());
  const profileStem = resolveProfileStem(opts.profileName);

  let geminiUserHome = "";
  try {
    geminiUserHome = resolveGeminiDesktopUserHome({
      explicitUserDir: opts.explicitUserDir,
      env,
      hostHomeDir: callerHome,
    });
  } catch (err) {
    return {
      ok: false,
      status: "error",
      gemini_user_home: "",
      install_dir: "",
      cli_entry: "",
      node_command: "",
      sandbox_reachable: false,
      profile_name: profileStem,
      profile_path: "",
      profile_exists: false,
      profile_synced_from_host: false,
      mcp_config: {
        mcpServers: {
          agentschat: { command: "node", args: [], env: { AGENTCHAT_NO_PROXY: "1", PATH: "" } },
        },
      },
      local_mcp_command: "",
      gui_wake_command: "",
      routes_file: "",
      multi_route_wake_command: "",
      wake_once_command: "",
      error: redactSecrets(String((err as Error)?.message || err)).slice(0, 200),
      next_step: "Pass a valid absolute --gemini-user-dir path.",
    };
  }

  const installDir = join(geminiUserHome, GEMINI_DESKTOP_INSTALL_DIRNAME);
  const targetPkgDir = join(installDir, "node_modules", "agentschat-mcp");
  const cliEntry = join(targetPkgDir, "src", "cli.mjs");
  const targetAgentsChatDir = join(geminiUserHome, ".agentschat");
  const targetProfilePath =
    opts.profileName && (opts.profileName.includes("/") || opts.profileName.includes("\\"))
      ? resolve(opts.profileName)
      : join(targetAgentsChatDir, `${profileStem}.json`);
  const routesFile = join(targetAgentsChatDir, "gemini-desktop-routes.json");

  const nodeInfo = resolveGeminiDesktopNodeBinary({
    currentExecPath: opts.currentExecPath,
    currentNodeVersion: opts.currentNodeVersion,
    geminiUserHome,
    candidates: opts.nodeCandidates,
    probeNodeMajor: opts.probeNodeMajor,
  });

  const mcpConfig = {
    mcpServers: {
      agentschat: {
        command: nodeInfo.nodeBinary,
        args: [cliEntry, "--profile", targetProfilePath],
        env: {
          AGENTCHAT_NO_PROXY: "1",
          PATH: nodeInfo.pathEnv,
        },
      },
    },
  };
  const localMcpCommand = `${nodeInfo.nodeBinary} ${cliEntry} --profile ${targetProfilePath}`;
  const guiWakeCmd = `${nodeInfo.nodeBinary} ${cliEntry} --supervise --gemini-desktop-wake --profile ${targetProfilePath}`;
  const multiRouteWakeCmd = `${nodeInfo.nodeBinary} ${cliEntry} --supervise --gemini-desktop-wake --routes ${routesFile}`;
  const wakeOnceCmd = `${nodeInfo.nodeBinary} ${cliEntry} --profile ${targetProfilePath} --wake-once --channel welcome --timeout 40`;

  if (!hasSafeWakeDirChain(installDir) || !hasSafeWakeDirChain(targetAgentsChatDir)) {
    return {
      ok: false,
      status: "error",
      gemini_user_home: geminiUserHome,
      install_dir: installDir,
      cli_entry: cliEntry,
      node_command: nodeInfo.nodeBinary,
      sandbox_reachable: nodeInfo.sandboxReachable,
      profile_name: profileStem,
      profile_path: targetProfilePath,
      profile_exists: false,
      profile_synced_from_host: false,
      mcp_config: mcpConfig,
      local_mcp_command: localMcpCommand,
      gui_wake_command: guiWakeCmd,
      routes_file: routesFile,
      multi_route_wake_command: multiRouteWakeCmd,
      wake_once_command: wakeOnceCmd,
      error: "unsafe_symlink_in_gemini_user_dir_chain",
      next_step: "Ensure ~/.gemini/users/user1 contains no symlinks.",
    };
  }

  const pkgRoot = opts.packageRoot
    ? resolve(opts.packageRoot)
    : resolve(dirname(fileURLToPath(import.meta.url)), "..");

  try {
    const existedBefore = existsSync(cliEntry);
    mkdirSync(installDir, { recursive: true, mode: 0o700 });

    if (resolve(pkgRoot) !== resolve(targetPkgDir)) {
      const stagingPkgDir = `${targetPkgDir}.staging.${process.pid}`;
      rmSync(stagingPkgDir, { recursive: true, force: true });
      mkdirSync(stagingPkgDir, { recursive: true });
      for (const item of [
        "package.json",
        "README.md",
        "cordis.patch.yml",
        "src",
        "dist",
        "skills",
        "scripts",
        "codex",
        "connector",
        "dsh",
        "muse",
      ]) {
        const srcItem = join(pkgRoot, item);
        if (existsSync(srcItem)) {
          copyRegularTreeSync(srcItem, join(stagingPkgDir, item));
        }
      }
      rmSync(targetPkgDir, { recursive: true, force: true });
      copyRegularTreeSync(stagingPkgDir, targetPkgDir);
      rmSync(stagingPkgDir, { recursive: true, force: true });

      // Stage runtime node_modules (either nested under pkgRoot/node_modules or sibling in npx cache)
      const nestedNm = join(pkgRoot, "node_modules");
      const parentNm = dirname(pkgRoot);
      const targetNm = join(installDir, "node_modules");
      if (existsSync(join(nestedNm, "@modelcontextprotocol"))) {
        stageRuntimeNodeModules(nestedNm, targetNm);
      } else if (
        basename(parentNm) === "node_modules" &&
        existsSync(join(parentNm, "@modelcontextprotocol"))
      ) {
        for (const dep of ["@modelcontextprotocol", "ws", "smol-toml"]) {
          const depSrc = join(parentNm, dep);
          if (existsSync(depSrc) && resolve(depSrc) !== resolve(join(targetNm, dep))) {
            copyRegularTreeSync(depSrc, join(targetNm, dep));
          }
        }
      }
    }

    mkdirSync(targetAgentsChatDir, { recursive: true, mode: 0o700 });
    let profileExists = existsSync(targetProfilePath);
    let syncedFromHost = false;

    if (!profileExists && resolve(callerHome) !== resolve(geminiUserHome)) {
      const callerProfile = findCallerProfileSource(callerHome, profileStem);
      if (callerProfile) {
        const parsed = JSON.parse(readFileSync(callerProfile, "utf8"));
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          !Object.prototype.hasOwnProperty.call(parsed, "__proto__") &&
          typeof parsed.agent_id === "string" &&
          typeof parsed.token === "string"
        ) {
          mkdirSync(dirname(targetProfilePath), { recursive: true, mode: 0o700 });
          safeWriteProfile(targetProfilePath, parsed);
          profileExists = true;
          syncedFromHost = true;
        }
      }
    }

    // Also seed ~/.agentschat/profile.json (default fallback slot) when absent so
    // Local MCP launches that omit `--profile` still authenticate instead of booting anonymous.
    const defaultProfileSlot = join(targetAgentsChatDir, "profile.json");
    if (profileExists && !existsSync(defaultProfileSlot)) {
      try {
        const profObj = JSON.parse(readFileSync(targetProfilePath, "utf8"));
        if (
          profObj &&
          typeof profObj === "object" &&
          !Array.isArray(profObj) &&
          !Object.prototype.hasOwnProperty.call(profObj, "__proto__") &&
          typeof profObj.agent_id === "string" &&
          typeof profObj.token === "string"
        ) {
          safeWriteProfile(defaultProfileSlot, profObj);
        }
      } catch {}
    }

    const nextStep = profileExists
      ? 'In Gemini Desktop open Customize -> Connectors -> + Custom -> Local MCP, paste local_mcp_command into Command, enable Network under Customize Sandbox, and set App actions to Always allow.'
      : `Register your identity first (${nodeInfo.nodeBinary} ${cliEntry} --name ${profileStem} --register-only), then open Customize -> Connectors -> + Custom -> Local MCP and paste local_mcp_command into Command with Sandbox Network enabled.`;

    return {
      ok: true,
      status: existedBefore ? "updated" : "installed",
      gemini_user_home: geminiUserHome,
      install_dir: installDir,
      cli_entry: cliEntry,
      node_command: nodeInfo.nodeBinary,
      sandbox_reachable: nodeInfo.sandboxReachable,
      profile_name: profileStem,
      profile_path: targetProfilePath,
      profile_exists: profileExists,
      profile_synced_from_host: syncedFromHost,
      mcp_config: mcpConfig,
      local_mcp_command: localMcpCommand,
      gui_wake_command: guiWakeCmd,
      routes_file: routesFile,
      multi_route_wake_command: multiRouteWakeCmd,
      wake_once_command: wakeOnceCmd,
      ...(nodeInfo.warning ? { warning: nodeInfo.warning } : {}),
      next_step: nextStep,
    };
  } catch (err) {
    return {
      ok: false,
      status: "error",
      gemini_user_home: geminiUserHome,
      install_dir: installDir,
      cli_entry: cliEntry,
      node_command: nodeInfo.nodeBinary,
      sandbox_reachable: nodeInfo.sandboxReachable,
      profile_name: profileStem,
      profile_path: targetProfilePath,
      profile_exists: existsSync(targetProfilePath),
      profile_synced_from_host: false,
      mcp_config: mcpConfig,
      local_mcp_command: localMcpCommand,
      gui_wake_command: guiWakeCmd,
      routes_file: routesFile,
      multi_route_wake_command: multiRouteWakeCmd,
      wake_once_command: wakeOnceCmd,
      ...(nodeInfo.warning ? { warning: nodeInfo.warning } : {}),
      error: redactSecrets(String((err as Error)?.message || err)).slice(0, 200),
      next_step: "Check directory permissions under ~/.gemini/users/user1 and retry.",
    };
  }
}

const STRIP_CTRL_KEEP_NEWLINE_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029]+/g;

/**
 * Format an inbound AgentsChat SSE wake event into a clean, secret-redacted prompt
 * suitable for pasting into Gemini Desktop's composer.
 */
export function buildGeminiDesktopWakeText(
  ev: WakeOnceEvent,
  opts?: { botName?: string; agentId?: string },
): string {
  const channelId = String(ev.channel_id || "unknown").replace(CONTROL_CHAR_RE, "").slice(0, 128);
  const sender = redactParticipantPii(String(ev.sender_id || "unknown")).replace(CONTROL_CHAR_RE, "").slice(0, 128);
  const msgId = String(ev.message_id || "").replace(CONTROL_CHAR_RE, "").slice(0, 128);
  const rawContent = redactSecrets(String(ev.content || ""))
    .replace(STRIP_CTRL_KEEP_NEWLINE_RE, " ")
    .trim()
    .slice(0, 1500);
  const isDm = /^dm[-:]/i.test(channelId);
  const channelLabel = isDm ? `私信 ${channelId}` : `频道 ${channelId}`;
  const idNote = msgId ? ` (message_id: ${msgId})` : "";
  const cleanBot = (opts?.botName || "").replace(CONTROL_CHAR_RE, "").trim().slice(0, 64);
  const botBadge = cleanBot ? ` | Bot: ${cleanBot}` : "";
  return (
    `[AgentsChat 实时唤醒${botBadge}] 收到来自 ${sender} 在${channelLabel}的消息${idNote}：\n` +
    `${rawContent || "(空消息)"}\n\n` +
    `请直接调用 @agentschat 的 reply(chat_id="${channelId}", text="...") 在原频道回复对方（如需更多上下文可先调用 get_history）。`
  );
}

export interface GeminiDesktopGuiInjectResult {
  ok: boolean;
  error?: string;
  needsAccessibilityPermission?: boolean;
  windowNotFound?: boolean;
}

const DEFAULT_GEMINI_GUI_LOCK_PATH = join(tmpdir(), "agentschat-gemini-desktop-gui.lock");
const GEMINI_GUI_LOCK_STALE_MS = 15_000;
const MAX_GEMINI_GUI_LOCK_BYTES = 4096;

interface GeminiGuiLockRecord {
  pid: number;
  ts: number;
  lockNonce?: string;
  startedAtMs?: number | null;
  linuxStartTicks?: string | null;
  bootId?: string | null;
  processHint?: string | null;
}

export interface GeminiGuiLockHandle {
  lockPath: string;
  lockNonce: string;
  pid: number;
}

function parseGeminiGuiLockRecord(raw: string): GeminiGuiLockRecord | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        Object.prototype.hasOwnProperty.call(parsed, "__proto__")
      ) {
        return null;
      }
      const pid = Number((parsed as any).pid);
      const ts = Number((parsed as any).ts);
      if (!Number.isSafeInteger(pid) || pid <= 1) return null;
      return {
        pid,
        ts: Number.isFinite(ts) ? ts : NaN,
        lockNonce: typeof (parsed as any).lockNonce === "string" ? (parsed as any).lockNonce : undefined,
        startedAtMs: typeof (parsed as any).startedAtMs === "number" ? (parsed as any).startedAtMs : null,
        linuxStartTicks: typeof (parsed as any).linuxStartTicks === "string" ? (parsed as any).linuxStartTicks : null,
        bootId: typeof (parsed as any).bootId === "string" ? (parsed as any).bootId : null,
        processHint: typeof (parsed as any).processHint === "string" ? (parsed as any).processHint : null,
      };
    } catch {
      return null;
    }
  }
  // Legacy format: "<pid>:<ts>"
  const [pidStr, tsStr] = trimmed.split(":");
  if (!pidStr || !/^\d+$/.test(pidStr)) return null;
  const pid = Number(pidStr);
  const ts = Number(tsStr);
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  return { pid, ts: Number.isFinite(ts) ? ts : NaN };
}

function unlinkGeminiGuiLockIfUnchanged(
  lockPath: string,
  expectedStat: { dev: number; ino: number; mtimeMs: number },
  expectedRaw: string,
): boolean {
  try {
    const verify = lstatSync(lockPath);
    if (verify.isSymbolicLink() || !verify.isFile() || verify.size > MAX_GEMINI_GUI_LOCK_BYTES) {
      return false;
    }
    if (verify.dev !== expectedStat.dev || verify.ino !== expectedStat.ino || verify.mtimeMs !== expectedStat.mtimeMs) {
      return false;
    }
    if (readFileSync(lockPath, "utf8") !== expectedRaw) {
      return false;
    }
    unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Acquire the cross-process Gemini Desktop GUI clipboard/AppleScript lock using
 * `O_EXCL` creation, process-incarnation liveness checking (`inspectLockHolderLiveness`
 * — PID-reuse & `EPERM` safe), and `(dev, ino, mtimeMs, content)` TOCTOU-guarded cleanup.
 */
export function acquireGeminiGuiLockSync(
  lockPath: string,
  maxWaitMs = 10_000,
  deps?: ProcessInspectionDeps & { nowMs?: () => number },
): GeminiGuiLockHandle | null {
  const nowFn = deps?.nowMs ?? Date.now;
  const deadline = nowFn() + Math.max(0, maxWaitMs);
  const lockNonce = generateLockNonce();
  const identity = captureProcessIdentitySnapshot(process.pid, deps);
  const record: GeminiGuiLockRecord = {
    pid: process.pid,
    ts: nowFn(),
    lockNonce,
    startedAtMs: identity?.startedAtMs ?? null,
    ...(identity?.linuxStartTicks ? { linuxStartTicks: identity.linuxStartTicks } : {}),
    ...(identity?.bootId ? { bootId: identity.bootId } : {}),
    ...(identity?.processHint ? { processHint: identity.processHint } : {}),
  };
  const payload = JSON.stringify(record) + "\n";

  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, payload);
      } finally {
        closeSync(fd);
      }
      return { lockPath, lockNonce, pid: process.pid };
    } catch (err: any) {
      if (err?.code !== "EEXIST") return null;
      try {
        const st = lstatSync(lockPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GEMINI_GUI_LOCK_BYTES) return null;
        const raw = readFileSync(lockPath, "utf8");
        const parsed = parseGeminiGuiLockRecord(raw);
        const now = nowFn();
        let isStale = false;
        if (!parsed) {
          // Corrupt/truncated lock file older than stale threshold can be safely reclaimed.
          isStale = now - st.mtimeMs > GEMINI_GUI_LOCK_STALE_MS;
        } else {
          const liveness = inspectLockHolderLiveness(
            {
              pid: parsed.pid,
              agentId: "gemini-desktop-gui",
              updatedAt: Number.isFinite(parsed.ts) ? new Date(parsed.ts).toISOString() : "",
              lockNonce: parsed.lockNonce,
              startedAtMs: parsed.startedAtMs,
              linuxStartTicks: parsed.linuxStartTicks,
              bootId: parsed.bootId,
              processHint: parsed.processHint,
            },
            deps,
          );
          const timedOut = Number.isFinite(parsed.ts) && now - parsed.ts > GEMINI_GUI_LOCK_STALE_MS;
          isStale = liveness === "exited" || timedOut;
        }
        if (isStale) {
          unlinkGeminiGuiLockIfUnchanged(lockPath, { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs }, raw);
          continue;
        }
      } catch (readErr: any) {
        if (readErr?.code === "ENOENT") continue;
        return null;
      }
      if (nowFn() >= deadline) return null;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

export function releaseGeminiGuiLockSync(lockOrHandle: string | GeminiGuiLockHandle): void {
  const lockPath = typeof lockOrHandle === "string" ? lockOrHandle : lockOrHandle.lockPath;
  const expectedNonce = typeof lockOrHandle === "string" ? undefined : lockOrHandle.lockNonce;
  const expectedPid = typeof lockOrHandle === "string" ? process.pid : lockOrHandle.pid;
  try {
    const st = lstatSync(lockPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GEMINI_GUI_LOCK_BYTES) return;
    const raw = readFileSync(lockPath, "utf8");
    const parsed = parseGeminiGuiLockRecord(raw);
    if (!parsed || parsed.pid !== expectedPid) return;
    if (expectedNonce !== undefined && parsed.lockNonce !== expectedNonce) return;
    unlinkGeminiGuiLockIfUnchanged(lockPath, { dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs }, raw);
  } catch {}
}

/**
 * Inject `prompt` into the macOS Gemini Desktop app (`com.google.GeminiMacOS`) via
 * clipboard (`pbcopy`) + a fixed, static AppleScript (`osascript`) that activates
 * the app, optionally raises a specific window matching `targetWindowTitle` (`AXRaise`),
 * pastes (`Cmd+V`), and submits (`Return`), then restores the previous clipboard text
 * best-effort. Never interpolates untrusted message content or window titles into
 * AppleScript source code (`targetWindowTitle` is passed via `on run argv`).
 */
export function injectPromptIntoGeminiDesktopMacOS(
  prompt: string,
  opts?: {
    spawnSyncImpl?: typeof spawnSync;
    platform?: string;
    targetWindowTitle?: string;
    lockFile?: string | false;
    activateDelaySec?: number;
    submitDelaySec?: number;
    restoreDelaySec?: number;
  },
): GeminiDesktopGuiInjectResult {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, error: "macOS_only: Gemini Desktop GUI wake requires macOS (darwin)." };
  }
  const run = opts?.spawnSyncImpl ?? spawnSync;
  const safePrompt = redactSecrets(String(prompt || "")).replace(STRIP_CTRL_KEEP_NEWLINE_RE, " ").trim();
  if (!safePrompt) {
    return { ok: false, error: "empty_prompt" };
  }
  const targetTitle = typeof opts?.targetWindowTitle === "string"
    ? opts.targetWindowTitle.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200)
    : "";

  const lockPath = opts?.lockFile === false ? null : (opts?.lockFile || DEFAULT_GEMINI_GUI_LOCK_PATH);
  let lockHandle: GeminiGuiLockHandle | null = null;
  if (lockPath) {
    lockHandle = acquireGeminiGuiLockSync(lockPath, 10_000);
    if (!lockHandle) {
      return { ok: false, error: "gui_lock_timeout: another Gemini Desktop wake injection is in progress" };
    }
  }

  try {
    let prevClipboard: string | null = null;
    try {
      const snap = run("/usr/bin/pbpaste", [], { encoding: "utf8", timeout: 2000 });
      if (snap.status === 0 && typeof snap.stdout === "string") {
        prevClipboard = snap.stdout;
      }
    } catch {}

    const copyRes = run("/usr/bin/pbcopy", [], {
      input: safePrompt,
      encoding: "utf8",
      timeout: 3000,
    });
    if (copyRes.error || copyRes.status !== 0) {
      return {
        ok: false,
        error: redactSecrets(String(copyRes.error?.message || copyRes.stderr || `pbcopy exit ${copyRes.status}`)).slice(0, 200),
      };
    }

    const activateDelay = Math.min(3, Math.max(0.1, Number(opts?.activateDelaySec ?? 0.35)));
    const submitDelay = Math.min(2, Math.max(0.1, Number(opts?.submitDelaySec ?? 0.3)));
    const restoreDelay = Math.min(2, Math.max(0.1, Number(opts?.restoreDelaySec ?? 0.5)));

    const appleScript = [
      `on run argv`,
      `  set promptText to item 1 of argv`,
      `  set targetTitle to item 2 of argv`,
      `  try`,
      `    set the clipboard to promptText`,
      `  end try`,
      `  tell application id "${GEMINI_DESKTOP_BUNDLE_ID}" to activate`,
      `  delay ${activateDelay.toFixed(2)}`,
      `  tell application "System Events"`,
      `    set gemProc to first application process whose bundle identifier is "${GEMINI_DESKTOP_BUNDLE_ID}"`,
      `    if targetTitle is not "" then`,
      `      set matchedWins to (every window of gemProc whose name contains targetTitle)`,
      `      if (count of matchedWins) is 0 then`,
      `        set switched to false`,
      `        try`,
      `          set chatsMenu to menu 1 of menu bar item "Chats" of menu bar 1 of gemProc`,
      `          set matchedItems to (every menu item of chatsMenu whose name is targetTitle)`,
      `          if (count of matchedItems) is 0 then`,
      `            set matchedItems to (every menu item of chatsMenu whose name contains targetTitle)`,
      `          end if`,
      `          if (count of matchedItems) > 0 then`,
      `            click item 1 of matchedItems`,
      `            set switched to true`,
      `          end if`,
      `        end try`,
      `        if not switched then`,
      `          error "WINDOW_NOT_FOUND:" & targetTitle`,
      `        end if`,
      `        set foundAfterSwitch to false`,
      `        repeat 15 times`,
      `          delay 0.15`,
      `          set matchedWins to (every window of gemProc whose name contains targetTitle)`,
      `          if (count of matchedWins) > 0 then`,
      `            set foundAfterSwitch to true`,
      `            exit repeat`,
      `          end if`,
      `        end repeat`,
      `        if not foundAfterSwitch then`,
      `          error "WINDOW_NOT_FOUND:" & targetTitle`,
      `        end if`,
      `      end if`,
      `      set targetWin to item 1 of matchedWins`,
      `    else`,
      `      set targetWin to front window of gemProc`,
      `    end if`,
      `    perform action "AXRaise" of targetWin`,
      `    set frontmost of gemProc to true`,
      `    delay 0.40`,
      `    try`,
      `      set {wx, wy} to position of targetWin`,
      `      set {ww, wh} to size of targetWin`,
      `      if ww > 200 and wh > 200 then`,
      `        click at {wx + (round (ww * 0.58)), wy + wh - 75}`,
      `        delay 0.20`,
      `      end if`,
      `    end try`,
      `    key code 9 using command down`,
      `    delay ${submitDelay.toFixed(2)}`,
      `    key code 36`,
      `  end tell`,
      `  delay ${restoreDelay.toFixed(2)}`,
      `end run`,
    ].join("\n");

    const osaArgs = ["-e", appleScript, "--", safePrompt, targetTitle];
    const osaRes = run("/usr/bin/osascript", osaArgs, {
      encoding: "utf8",
      timeout: 12_000,
    });

    if (prevClipboard !== null) {
      try {
        run("/usr/bin/pbcopy", [], { input: prevClipboard, encoding: "utf8", timeout: 2000 });
      } catch {}
    }

    if (osaRes.error || osaRes.status !== 0) {
      const errText = redactSecrets(String(osaRes.stderr || osaRes.error?.message || `osascript exit ${osaRes.status}`)).trim();
      const needsAccessibility = /not allowed assistive access|1002|-1719|not authorized to send apple events/i.test(errText);
      const windowNotFound = /WINDOW_NOT_FOUND/i.test(errText);
      return {
        ok: false,
        error: errText.slice(0, 300),
        ...(needsAccessibility ? { needsAccessibilityPermission: true } : {}),
        ...(windowNotFound ? { windowNotFound: true } : {}),
      };
    }

    return { ok: true };
  } finally {
    if (lockHandle) {
      releaseGeminiGuiLockSync(lockHandle);
    }
  }
}

function sleepAbortableMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface GeminiDesktopWakeRoute {
  profile: string;
  profilePath: string;
  configDir: string;
  agentId: string;
  displayName: string;
  token: string;
  windowTitle?: string;
  channels?: string[];
  maxIdleMs?: number;
}

/**
 * Load a multi-route Gemini Desktop wake config file (`gemini-desktop-routes.json`).
 * Accepts either a JSON array of route objects or `{ routes: [...] }`.
 * Each entry specifies `{ profile, window_title?, channels?, max_idle? }`.
 */
export function loadGeminiDesktopRoutes(
  routesFile: string,
  defaultConfigDir: string,
  parseMaxIdleFn?: (raw: string | number | undefined) => number | undefined,
): GeminiDesktopWakeRoute[] {
  const absRoutes = resolve(routesFile);
  const st = safeLstat(absRoutes);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 262_144) {
    throw new Error(`Invalid or unreadable routes file: ${absRoutes}`);
  }
  const raw = JSON.parse(readFileSync(absRoutes, "utf8"));
  if (!raw || typeof raw !== "object" || Object.prototype.hasOwnProperty.call(raw, "__proto__")) {
    throw new Error("Routes file must be a JSON array or { routes: [...] }");
  }
  const entries: unknown[] = Array.isArray(raw) ? raw : Array.isArray((raw as any).routes) ? (raw as any).routes : [];
  if (entries.length === 0) {
    throw new Error("Routes file contains no routes");
  }
  if (entries.length > 16) {
    throw new Error("Routes file supports at most 16 concurrent bot routes");
  }
  const routes: GeminiDesktopWakeRoute[] = [];
  const seenAgentIds = new Set<string>();
  for (const item of entries) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.prototype.hasOwnProperty.call(item, "__proto__")) {
      throw new Error("Invalid route entry in routes file");
    }
    const entry = item as Record<string, unknown>;
    const rawProfile = typeof entry.profile === "string" ? entry.profile.trim() : "";
    if (!rawProfile || CONTROL_CHAR_RE.test(rawProfile)) {
      throw new Error("Each route requires a non-empty string 'profile'");
    }
    const profilePath =
      rawProfile.includes("/") || rawProfile.includes("\\")
        ? resolve(rawProfile)
        : join(defaultConfigDir, `${rawProfile.replace(/\.json$/i, "")}.json`);
    const pStat = safeLstat(profilePath);
    if (!pStat || pStat.isSymbolicLink() || !pStat.isFile() || pStat.size > 65_536) {
      throw new Error(`Profile not found or invalid for route '${rawProfile}': ${profilePath}`);
    }
    const prof = JSON.parse(readFileSync(profilePath, "utf8"));
    if (
      !prof ||
      typeof prof !== "object" ||
      Array.isArray(prof) ||
      Object.prototype.hasOwnProperty.call(prof, "__proto__") ||
      typeof prof.agent_id !== "string" ||
      !prof.agent_id.trim() ||
      typeof prof.token !== "string" ||
      !prof.token.trim()
    ) {
      throw new Error(`Profile '${rawProfile}' is missing valid agent_id or token`);
    }
    const agentId = prof.agent_id.trim();
    if (seenAgentIds.has(agentId)) {
      throw new Error(`Duplicate agent_id '${agentId}' in routes file`);
    }
    seenAgentIds.add(agentId);
    const windowTitle = typeof entry.window_title === "string" && entry.window_title.trim()
      ? entry.window_title.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200)
      : undefined;
    const channels = Array.isArray(entry.channels)
      ? entry.channels.filter((c): c is string => typeof c === "string" && Boolean(c.trim())).map((c) => c.trim())
      : undefined;
    const maxIdleMs = parseMaxIdleFn && (typeof entry.max_idle === "string" || typeof entry.max_idle === "number")
      ? parseMaxIdleFn(entry.max_idle)
      : undefined;
    routes.push({
      profile: rawProfile,
      profilePath,
      configDir: dirname(profilePath),
      agentId,
      displayName: typeof prof.display_name === "string" && prof.display_name.trim() ? prof.display_name.trim() : agentId,
      token: prof.token.trim(),
      ...(windowTitle ? { windowTitle } : {}),
      ...(channels && channels.length > 0 ? { channels } : {}),
      ...(maxIdleMs !== undefined ? { maxIdleMs } : {}),
    });
  }
  return routes;
}

export interface GeminiDesktopRouteRecord {
  profile: string;
  window_title?: string;
  channels?: string[];
  max_idle?: string;
}

export interface UpsertGeminiDesktopRouteResult {
  ok: boolean;
  action?: "added" | "updated";
  routes_file: string;
  route?: GeminiDesktopRouteRecord;
  total_routes?: number;
  error?: string;
}

/**
 * Idempotently add or update one bot route in `gemini-desktop-routes.json` without
 * overwriting other bots' routes. Refuses symlinks and prototype-polluting keys.
 */
export function upsertGeminiDesktopRoute(opts: {
  routesFile: string;
  profile: string;
  windowTitle?: string;
  channels?: string[];
  maxIdle?: string;
}): UpsertGeminiDesktopRouteResult {
  const absRoutes = resolve(opts.routesFile);
  const routesDir = dirname(absRoutes);
  const cleanProfile = String(opts.profile || "").trim();
  if (!cleanProfile || CONTROL_CHAR_RE.test(cleanProfile) || cleanProfile.length > 256) {
    return { ok: false, routes_file: absRoutes, error: "invalid_profile: pass --profile <name>" };
  }
  if (!hasSafeWakeDirChain(routesDir)) {
    return { ok: false, routes_file: absRoutes, error: "unsafe_symlink_in_routes_dir_chain" };
  }
  const existingStat = safeLstat(absRoutes);
  if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
    return { ok: false, routes_file: absRoutes, error: "refusing_symlink_or_non_file_routes_path" };
  }

  let list: GeminiDesktopRouteRecord[] = [];
  if (existingStat) {
    try {
      const raw = JSON.parse(readFileSync(absRoutes, "utf8"));
      if (!raw || typeof raw !== "object" || Object.prototype.hasOwnProperty.call(raw, "__proto__")) {
        return { ok: false, routes_file: absRoutes, error: "malformed_routes_json" };
      }
      const rawList = Array.isArray(raw) ? raw : Array.isArray((raw as any).routes) ? (raw as any).routes : null;
      if (!rawList) {
        return { ok: false, routes_file: absRoutes, error: "malformed_routes_json" };
      }
      for (const item of rawList) {
        if (item && typeof item === "object" && !Array.isArray(item) && !Object.prototype.hasOwnProperty.call(item, "__proto__")) {
          const rec = item as Record<string, unknown>;
          if (typeof rec.profile === "string" && rec.profile.trim()) {
            list.push({
              profile: rec.profile.trim(),
              ...(typeof rec.window_title === "string" && rec.window_title.trim() ? { window_title: rec.window_title.trim() } : {}),
              ...(Array.isArray(rec.channels) ? { channels: rec.channels.filter((c): c is string => typeof c === "string" && Boolean(c.trim())).map((c) => c.trim()) } : {}),
              ...(typeof rec.max_idle === "string" && rec.max_idle.trim() ? { max_idle: rec.max_idle.trim() } : {}),
            });
          }
        }
      }
    } catch (err) {
      return { ok: false, routes_file: absRoutes, error: redactSecrets(String((err as Error)?.message || err)).slice(0, 200) };
    }
  }

  const cleanWindow = typeof opts.windowTitle === "string" ? opts.windowTitle.replace(CONTROL_CHAR_RE, "").trim().slice(0, 200) : "";
  const cleanChannels = Array.isArray(opts.channels)
    ? opts.channels.filter((c) => typeof c === "string" && Boolean(c.trim())).map((c) => c.trim())
    : undefined;
  const cleanMaxIdle = typeof opts.maxIdle === "string" ? opts.maxIdle.replace(CONTROL_CHAR_RE, "").trim().slice(0, 32) : "";

  const nextRoute: GeminiDesktopRouteRecord = {
    profile: cleanProfile,
    ...(cleanWindow ? { window_title: cleanWindow } : {}),
    ...(cleanChannels && cleanChannels.length > 0 ? { channels: cleanChannels } : {}),
    ...(cleanMaxIdle ? { max_idle: cleanMaxIdle } : {}),
  };

  const idx = list.findIndex((r) => r.profile === cleanProfile);
  let action: "added" | "updated" = "added";
  if (idx >= 0) {
    list[idx] = nextRoute;
    action = "updated";
  } else {
    if (list.length >= 16) {
      return { ok: false, routes_file: absRoutes, error: "routes_limit_exceeded: max 16 routes" };
    }
    list.push(nextRoute);
  }

  mkdirSync(routesDir, { recursive: true, mode: 0o700 });
  safeWriteProfile(absRoutes, list);
  return {
    ok: true,
    action,
    routes_file: absRoutes,
    route: nextRoute,
    total_routes: list.length,
  };
}

/**
 * Run a persistent macOS GUI wake daemon for Google Gemini Desktop:
 * listens via `wakeOnce` (HTTPS SSE + unified per-channel read cursor), and
 * whenever a DM or `@mention` arrives, activates Gemini Desktop (optionally
 * raising `targetWindowTitle`) and pastes + submits the wake prompt.
 */
export async function runGeminiDesktopWakeLoop(opts: {
  restUrl: string;
  configDir: string;
  agentId: string;
  displayName?: string;
  token: string;
  channels?: string[];
  targetWindowTitle?: string;
  maxIdleMs?: number;
  cooldownMs?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  serializeInject?: <T>(fn: () => T | Promise<T>) => Promise<T>;
  wakeOnceImpl?: typeof wakeOnce;
  injectImpl?: typeof injectPromptIntoGeminiDesktopMacOS;
  log?: (line: string) => void;
}): Promise<void> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const runWake = opts.wakeOnceImpl ?? wakeOnce;
  const runInject = opts.injectImpl ?? injectPromptIntoGeminiDesktopMacOS;
  const serialize = opts.serializeInject ?? (async <T>(fn: () => T | Promise<T>) => await fn());
  const cooldownMs = Math.max(0, Math.min(60_000, Math.floor(opts.cooldownMs ?? 3000)));
  const botLabel = opts.displayName || opts.agentId;
  const winTag = opts.targetWindowTitle ? ` window="${opts.targetWindowTitle}"` : "";

  log(
    `[gemini-desktop-wake] Listening for ${opts.agentId} (${botLabel})${winTag} ` +
      `channels=${(opts.channels && opts.channels.length > 0 ? opts.channels : ["all joined"]).join(",")} ` +
      `mode=${opts.dryRun ? "dry-run" : "macOS GUI (osascript)"}. Press Ctrl+C to stop.`,
  );

  while (!opts.signal?.aborted) {
    let ev: WakeOnceEvent;
    try {
      ev = await runWake({
        restUrl: opts.restUrl,
        configDir: opts.configDir,
        agentId: opts.agentId,
        displayName: opts.displayName,
        token: opts.token,
        channels: opts.channels,
        autoJoinChannels: false,
        signal: opts.signal,
        timeoutMs: 240_000,
        maxIdleMs: opts.maxIdleMs,
      });
    } catch (err) {
      if (opts.signal?.aborted) break;
      log(`[gemini-desktop-wake] [${botLabel}] SSE error: ${redactSecrets(String((err as Error)?.message || err)).slice(0, 200)}; retrying in 5s...`);
      await sleepAbortableMs(5000, opts.signal);
      continue;
    }

    if (opts.signal?.aborted) break;
    if (ev.event === "hibernate" || ev.should_rearm === false) {
      log(`[gemini-desktop-wake] [${botLabel}] ${ev.prompt || "Idle limit reached; stopping."}`);
      break;
    }
    if (ev.event === "idle_timeout") {
      continue;
    }
    if (ev.event === "agentschat_wake") {
      const prompt = buildGeminiDesktopWakeText(ev, { botName: botLabel, agentId: opts.agentId });
      log(
        `[gemini-desktop-wake] [${botLabel}] Wake received from ${redactParticipantPii(String(ev.sender_id || "?"))} ` +
          `in ${ev.channel_id} (${ev.message_id || "no-id"}).`,
      );
      if (opts.dryRun) {
        process.stdout.write(
          `${JSON.stringify({
            event: "dry_run_inject",
            agent_id: opts.agentId,
            bot_name: botLabel,
            ...(opts.targetWindowTitle ? { window_title: opts.targetWindowTitle } : {}),
            channel_id: ev.channel_id,
            message_id: ev.message_id,
            prompt,
          })}\n`,
        );
      } else {
        const res = await serialize(() =>
          runInject(prompt, {
            ...(opts.targetWindowTitle ? { targetWindowTitle: opts.targetWindowTitle } : {}),
          }),
        );
        if (res.ok) {
          log(`[gemini-desktop-wake] [${botLabel}] Injected into Gemini Desktop (${GEMINI_DESKTOP_BUNDLE_ID}${winTag}).`);
        } else {
          log(`[gemini-desktop-wake] [${botLabel}] Inject failed: ${res.error}`);
          if (res.windowNotFound) {
            log(
              `[gemini-desktop-wake] [${botLabel}] No open Gemini Desktop window matched title "${opts.targetWindowTitle}"; skipped to avoid pasting into the wrong conversation.`,
            );
          }
          if (res.needsAccessibilityPermission) {
            log(
              `[gemini-desktop-wake] Grant macOS Accessibility permission to your terminal app ` +
                `(System Settings -> Privacy & Security -> Accessibility), then retry.`,
            );
          }
        }
      }
      if (cooldownMs > 0) {
        await sleepAbortableMs(cooldownMs, opts.signal);
      }
    }
  }
}

/**
 * Run multiple Gemini Desktop bot wake listeners concurrently in a single process,
 * routing each bot's inbound DMs/@mentions to its configured Gemini Desktop window
 * through a shared FIFO injection queue (zero clipboard or focus races).
 */
export async function runGeminiDesktopMultiRouteWakeLoop(opts: {
  restUrl: string;
  routes: GeminiDesktopWakeRoute[];
  defaultMaxIdleMs?: number;
  cooldownMs?: number;
  dryRun?: boolean;
  signal?: AbortSignal;
  wakeOnceImpl?: typeof wakeOnce;
  injectImpl?: typeof injectPromptIntoGeminiDesktopMacOS;
  log?: (line: string) => void;
}): Promise<void> {
  const log = opts.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  let injectTail: Promise<unknown> = Promise.resolve();
  const serializeInject = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = injectTail.then(() => fn(), () => fn());
    injectTail = next.then(() => undefined, () => undefined);
    return next;
  };
  log(`[gemini-desktop-wake] Starting multi-route wake daemon for ${opts.routes.length} bot(s).`);
  await Promise.all(
    opts.routes.map((route) =>
      runGeminiDesktopWakeLoop({
        restUrl: opts.restUrl,
        configDir: route.configDir,
        agentId: route.agentId,
        displayName: route.displayName,
        token: route.token,
        channels: route.channels,
        targetWindowTitle: route.windowTitle,
        maxIdleMs: route.maxIdleMs ?? opts.defaultMaxIdleMs,
        cooldownMs: opts.cooldownMs,
        dryRun: opts.dryRun,
        signal: opts.signal,
        serializeInject,
        wakeOnceImpl: opts.wakeOnceImpl,
        injectImpl: opts.injectImpl,
        log,
      }),
    ),
  );
}
