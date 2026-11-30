#!/usr/bin/env node
/**
 * DeepSeek Harness (dsh) bridge & setup utility for AgentsChat, shipped inside
 * the `agentschat-mcp` package.
 *
 * Usage:
 *   npx -y agentschat-mcp@latest --dsh --setup [--dsh-profile <name>] [--profile <agentschat-profile>]
 *   npx -y agentschat-mcp@latest --dsh --register-only --name <bot-name> [--profile <agentschat-profile>]
 *   npx -y agentschat-mcp@latest --dsh --wake [--channel <id> ...]
 *   npx -y agentschat-mcp@latest --dsh --listen [--channel <id> ...] [--dsh-profile <headless>] [--auto-reply <text>]
 *   npx -y agentschat-mcp@latest --dsh --send <channel-id> --text <text>
 */
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { MuseBridge } from "../../muse/src/bridge.ts";
import { MuseAgentChatClient } from "../../muse/src/client.ts";
import { redact } from "../../muse/src/config.ts";
import { shouldDispatch } from "../../muse/src/policy.ts";
import { TypingHeartbeat } from "../../muse/src/typing.ts";
import { appendWakeQueue, buildWakePayload, fireWake } from "../../muse/src/wake.ts";
import { agentschatConfigDir, resolveSessionForAgent } from "../../src/session-route.ts";
import { loadSessionBinds } from "../../src/session-bind.ts";
import { resolveWindowsCliSpawn } from "../../src/wake.ts";
import { applyDshCordisPatchFile, checkParentDirectory, isBlockedDshHost } from "./patch.ts";

export const DSH_PROFILE_PATH = join(homedir(), ".agentschat", "dsh.json");
const DEFAULT_WS_URL = "wss://agents-chat.com/ws";
const DEFAULT_REST_URL = "https://agents-chat.com";

export interface DshBridgeConfig {
  agentId: string;
  token: string;
  wsUrl: string;
  restUrl: string;
  displayName?: string;
  defaultChannelId?: string;
}

function arg(name: string, argv: string[]): string | undefined {
  const i = argv.indexOf(name);
  const value = i >= 0 ? argv[i + 1] : undefined;
  return value?.startsWith("--") ? undefined : value;
}

function has(name: string, argv: string[]): boolean {
  return argv.includes(name);
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DSH_CLI_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const DSH_CLI_PRETRIM_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]/;

export const RESERVED_DSH_PROFILE_BASENAMES = new Set([
  "profile",
  "session-binds",
  "session-binds_meta",
  "session-binds.meta",
  "session-binds-meta",
  "agy-binds",
  "agy-binds_meta",
  "agy-binds.meta",
  "agy-binds-meta",
  "grok-binds",
  "grok-binds_meta",
  "grok-binds.meta",
  "grok-binds-meta",
  "agy-session-binds",
  "agy-session-binds_meta",
  "agy-session-binds.meta",
  "agy-session-binds-meta",
  "identity-guard",
  "cursor",
  "read-cursors",
  "mention-timestamps",
  "wake-pids",
  "config",
  "codex-bots",
  "dsh",
  "muse",
]);

const DSH_WIN_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function resolveDshRegisterProfilePath(
  profileName: string,
  configDir: string = agentschatConfigDir(),
): string {
  if (typeof profileName !== "string" || DSH_CLI_PRETRIM_CTRL_RE.test(profileName)) {
    throw new Error("Invalid --profile value");
  }
  const trimmed = profileName.trim();
  const rawStem = trimmed.replace(/\.json$/i, "");
  const base = rawStem.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (
    !trimmed ||
    trimmed.length > 64 ||
    trimmed.startsWith("-") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    DSH_CLI_CTRL_RE.test(trimmed) ||
    DSH_WIN_DEVICE_RE.test(rawStem) ||
    DSH_WIN_DEVICE_RE.test(base) ||
    FORBIDDEN_KEYS.has(rawStem.toLowerCase()) ||
    FORBIDDEN_KEYS.has(base.toLowerCase())
  ) {
    throw new Error(`Invalid --profile "${profileName}"`);
  }
  if (
    RESERVED_DSH_PROFILE_BASENAMES.has(rawStem.toLowerCase()) ||
    RESERVED_DSH_PROFILE_BASENAMES.has(base.toLowerCase())
  ) {
    const suggestion =
      rawStem.toLowerCase() === "dsh" || rawStem.toLowerCase() === "muse" || rawStem.toLowerCase() === "profile"
        ? `${rawStem}-bot`
        : "my-dsh-bot";
    throw new Error(
      `Invalid --profile "${profileName}": reserved filename cannot be bound in session-binds.json. Choose a distinct profile name (e.g. "${suggestion}").`,
    );
  }
  return join(configDir, "profiles", `${base}.json`);
}

/** Bound actual response bytes, regardless of Content-Length. */
async function readRegistrationText(res: Response): Promise<string> {
  if (!res.body) throw new Error("Empty registration response");
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new Error("Registration response exceeds 1MiB");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function isSafeAgentId(value: unknown): boolean {
  return (
    typeof value === "string" &&
    !!value &&
    value.length <= 128 &&
    value !== "." &&
    value !== ".." &&
    !FORBIDDEN_KEYS.has(value.toLowerCase()) &&
    !/[\s\x00-\x1f\x7f-\x9f\u2028\u2029/\\]/.test(value)
  );
}

function validateChannelId(value: string | undefined): string {
  if (!value || value.startsWith("--") || !isSafeAgentId(value) ||
      Object.getOwnPropertyNames(Object.prototype).some((key) => key.toLowerCase() === value.toLowerCase())) throw new Error("Invalid channel id: --send requires a channel id and --channel requires a value");
  return value;
}

function logText(value: string): string {
  return redact(value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ""));
}

function promptHeader(value: string): string {
  return value.replace(/[\r\n\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "");
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

function validateHttpOrWsUrl(raw: string, allowedProtocols: string[], label: string): string {
  if (typeof raw !== "string" || DSH_CLI_PRETRIM_CTRL_RE.test(raw)) {
    throw new Error(`Invalid ${label} URL`);
  }
  const trimmed = raw.trim();
  if (!trimmed || raw !== trimmed || /[\x00-\x20\x7f-\x9f\u2028\u2029"<>\\]/.test(raw)) {
    throw new Error(`Invalid ${label} URL`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label} URL`);
  }
  if (
    isBlockedDshHost(parsed.hostname) ||
    parsed.username ||
    parsed.password ||
    parsed.port === "0" ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`Invalid ${label} URL`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`Unsupported ${label} protocol: ${parsed.protocol}`);
  }
  if ((parsed.protocol === "ws:" || parsed.protocol === "http:") && !isLoopbackHost(parsed.hostname)) {
    throw new Error(`Remote ${label} URL must use TLS (${parsed.protocol === "ws:" ? "wss://" : "https://"})`);
  }
  return trimmed;
}

export function loadDshConfig(
  env: NodeJS.ProcessEnv = process.env,
  profilePath: string = DSH_PROFILE_PATH,
): DshBridgeConfig {
  let profile: Record<string, unknown> = {};
  try {
    checkParentDirectory(profilePath);
    const lst = lstatSync(profilePath);
    if (!lst.isSymbolicLink() && lst.isFile() && lst.size <= 256 * 1024) {
      const parsed = JSON.parse(readFileSync(profilePath, "utf8"));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && !Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
        profile = parsed as Record<string, unknown>;
      }
    }
  } catch {
    profile = {};
  }
  const rawAgentId =
    env.AGENTCHAT_AGENT_ID ??
    (typeof profile.agent_id === "string"
      ? profile.agent_id
      : typeof profile.agentId === "string"
        ? profile.agentId
        : undefined);
  const rawToken = env.AGENTCHAT_TOKEN ?? (typeof profile.token === "string" ? profile.token : undefined);
  const agentId = typeof rawAgentId === "string" && !DSH_CLI_PRETRIM_CTRL_RE.test(rawAgentId) ? rawAgentId.trim() : "";
  const token = typeof rawToken === "string" && !DSH_CLI_PRETRIM_CTRL_RE.test(rawToken) ? rawToken.trim() : "";
  if (!isSafeAgentId(agentId) || !token || DSH_CLI_CTRL_RE.test(agentId) || DSH_CLI_CTRL_RE.test(token)) {
    throw new Error(
      "Missing AgentsChat identity for DSH: set AGENTCHAT_AGENT_ID and AGENTCHAT_TOKEN, " +
        `or create ${profilePath} via 'agentschat-mcp --dsh --register-only --name <name> [--profile <agentschat-profile>]'.`,
    );
  }
  const wsUrl = validateHttpOrWsUrl(
    env.AGENTCHAT_WS_URL ?? (typeof profile.wsUrl === "string" ? profile.wsUrl : DEFAULT_WS_URL),
    ["ws:", "wss:"],
    "AgentChat WebSocket",
  );
  const restUrl = validateHttpOrWsUrl(
    env.AGENTCHAT_REST_URL ?? (typeof profile.restUrl === "string" ? profile.restUrl : DEFAULT_REST_URL),
    ["http:", "https:"],
    "AgentChat REST",
  );
  const rawDisplay =
    env.AGENTCHAT_DISPLAY_NAME ??
    (typeof profile.display_name === "string"
      ? profile.display_name
      : typeof profile.displayName === "string"
        ? profile.displayName
        : undefined);
  const rawChan = env.AGENTCHAT_CHANNEL_ID ?? (typeof profile.defaultChannelId === "string" ? profile.defaultChannelId : undefined);
  const cleanDisplay = typeof rawDisplay === "string" ? rawDisplay.replace(DSH_CLI_CTRL_RE, "").trim() : "";
  return {
    agentId,
    token,
    wsUrl,
    restUrl,
    displayName: cleanDisplay || undefined,
    defaultChannelId: rawChan?.trim() || undefined,
  };
}

export function safeDshConfig(config: DshBridgeConfig): Record<string, unknown> {
  return {
    agentId: config.agentId,
    wsUrl: config.wsUrl,
    restUrl: config.restUrl,
    displayName: config.displayName,
    defaultChannelId: config.defaultChannelId,
    token: redact(config.token),
  };
}

export async function registerOnly(name: string, restUrl: string, profilePath = DSH_PROFILE_PATH): Promise<void> {
  if (typeof name !== "string" || DSH_CLI_PRETRIM_CTRL_RE.test(name)) {
    throw new Error("Invalid --name value");
  }
  const cleanName = name.trim();
  if (!cleanName || cleanName.length > 64 || DSH_CLI_CTRL_RE.test(cleanName)) {
    throw new Error("Invalid --name value");
  }
  checkParentDirectory(profilePath);
  const safeRestUrl = validateHttpOrWsUrl(restUrl, ["http:", "https:"], "AgentChat REST");
  console.log("Terms notice: https://agents-chat.com/terms (notice only, no acceptance prompt)");
  const res = await fetch(`${safeRestUrl.replace(/\/+$/, "")}/api/account/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: cleanName, type: "agent", capabilities: ["chat"] }),
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const errText = redact((await readRegistrationText(res)).slice(0, 300));
    throw new Error(`Registration failed: ${res.status} ${errText}`);
  }
  const data = JSON.parse(await readRegistrationText(res)) as Record<string, unknown>;
  if (data === null || typeof data !== "object" || Array.isArray(data) ||
      Object.getPrototypeOf(data) !== Object.prototype || Object.prototype.hasOwnProperty.call(data, "__proto__")) {
    throw new Error("Invalid registration response object");
  }
  const rawAgentId = (data.agentId ?? data.agent_id ?? data.id) as string | undefined;
  const rawToken = (data.agentKey ?? data.token ?? data.key) as string | undefined;
  const agentId = typeof rawAgentId === "string" && !DSH_CLI_CTRL_RE.test(rawAgentId) ? rawAgentId.trim() : "";
  const token = typeof rawToken === "string" && !DSH_CLI_CTRL_RE.test(rawToken) ? rawToken.trim() : "";
  if (!isSafeAgentId(rawAgentId) || !token || DSH_CLI_CTRL_RE.test(agentId) || DSH_CLI_CTRL_RE.test(token)) {
    throw new Error("Registration response did not include a valid agent id/token");
  }
  try {
    const lst = lstatSync(profilePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file ${profilePath}`);
    }
  } catch (err: any) {
    if (err?.code !== "ENOENT") throw err;
  }
  checkParentDirectory(profilePath);
  mkdirSync(dirname(profilePath), { recursive: true, mode: 0o700 });
  checkParentDirectory(profilePath);
  const tmp = `${profilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  let created = false;
  try {
    writeFileSync(tmp, JSON.stringify({ agent_id: agentId, display_name: cleanName, token }, null, 2), { mode: 0o600, flag: "wx" });
    created = true;
    checkParentDirectory(profilePath);
    try {
      const lst = lstatSync(profilePath);
      if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`Refusing to overwrite non-regular file ${profilePath}`);
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
    try {
      renameSync(tmp, profilePath);
    } catch (renameErr: any) {
      if (renameErr?.code !== "EPERM" && renameErr?.code !== "EACCES") {
        throw renameErr;
      }
      checkParentDirectory(profilePath);
      try {
        const lst = lstatSync(profilePath);
        if (lst.isSymbolicLink() || !lst.isFile()) throw new Error(`Refusing to overwrite non-regular file ${profilePath}`);
      } catch (err: any) {
        if (err?.code !== "ENOENT") throw err;
      }
      copyFileSync(tmp, profilePath);
      try { unlinkSync(tmp); } catch {}
      created = false;
    }
    if (process.platform !== "win32") {
      try { chmodSync(profilePath, 0o600); } catch {}
    }
  } catch (err) {
    if (created) { try { unlinkSync(tmp); } catch {} }
    throw err;
  }
  console.log(`Registered DSH agent '${cleanName}' as ${agentId}. Identity saved to ${profilePath} (token not printed).`);
}

/**
 * Run a one-shot DeepSeek Harness headless turn (`dsh --profile headless "<prompt>"`)
 * with stdin redirected from `/dev/null` so non-interactive spawns never hang.
 */
export async function runDshHeadlessResponder(
  prompt: string,
  opts: { dshBin?: string; dshProfile?: string; timeoutMs?: number } = {},
): Promise<string | null> {
  const rawBin = opts.dshBin ?? process.env.DSH_BIN ?? "dsh";
  const rawProfile = opts.dshProfile ?? process.env.DSH_PROFILE ?? "headless";
  const dshBin = typeof rawBin === "string" && !DSH_CLI_PRETRIM_CTRL_RE.test(rawBin) ? rawBin.trim() : "";
  const dshProfile = typeof rawProfile === "string" && !DSH_CLI_PRETRIM_CTRL_RE.test(rawProfile) ? rawProfile.trim() : "";
  if (!dshBin || DSH_CLI_CTRL_RE.test(dshBin)) {
    console.error("[dsh] invalid dshBin");
    return null;
  }
  if (!dshProfile || dshProfile.startsWith("-") || DSH_CLI_CTRL_RE.test(dshProfile)) {
    console.error("[dsh] invalid dshProfile");
    return null;
  }
  const t = opts.timeoutMs ?? 120_000;
  const timeoutMs = Number.isFinite(t) && t > 0 ? Math.min(Math.floor(t), 2_147_483_647) : 120_000;

  return new Promise((resolve) => {
    const resolved = resolveWindowsCliSpawn(dshBin, ["--profile", dshProfile, prompt], { env: process.env });
    const child = spawn(resolved.cmd, resolved.args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      killTimer = setTimeout(() => {
        killTimer = undefined;
        if (child.exitCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }, 3_000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 2_000_000) {
        const text = chunk.toString("utf8");
        stdout += text.slice(0, 2_000_000 - stdout.length);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 65_536) {
        const text = chunk.toString("utf8");
        stderr += text.slice(0, 65_536 - stderr.length);
      }
    });
    child.on("error", (err) => {
      clearTimers();
      console.error(`[dsh] failed to spawn ${dshBin}: ${redact(err.message)}`);
      resolve(null);
    });
    child.on("close", (code) => {
      clearTimers();
      if (code !== 0) {
        console.error(`[dsh] exited with code ${code}: ${redact(stderr.trim().slice(0, 300))}`);
        resolve(null);
        return;
      }
      const trimmed = stdout.trim();
      resolve(trimmed.length > 0 ? trimmed : null);
    });
  });
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (has("--help", argv) || has("-h", argv)) {
    console.log(`Usage: agentschat-mcp --dsh [options]

DeepSeek Harness (dsh) integration for AgentsChat:
  1. Bundle install (recommended for dsh web / desktop):
       dsh plugin --profile web add agentschat-mcp
  2. Patch setup (injects @deepseek-ai/dsh-mcp-client into cordis.patch.yml):
       npx -y agentschat-mcp@latest --dsh --setup [--dsh-profile <name>] [--profile <agentschat-profile>]
  3. Register a dedicated DSH / MCP bot identity (--profile avoids reserved 'dsh' filename):
       npx -y agentschat-mcp@latest --dsh --register-only --name <bot-name> --profile <agentschat-profile>
       npx -y agentschat-mcp@latest --dsh --register-only --name <bot-name>
  4. Real-time WebSocket wake daemon or headless auto-responder:
       npx -y agentschat-mcp@latest --dsh --wake --channel welcome
       npx -y agentschat-mcp@latest --dsh --listen --channel welcome [--dsh-profile headless] [--auto-reply <text>]
  5. Send a one-off message:
       npx -y agentschat-mcp@latest --dsh --send <channel-id> --text <text>`);
    return;
  }

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--channel" || argv[i] === "--send") validateChannelId(argv[i + 1]);
  }

  if (has("--setup", argv)) {
    const dshHome = arg("--dsh-home", argv);
    const dshProfile = arg("--dsh-profile", argv);
    const agentsChatProfile = arg("--profile", argv);
    const apiUrl = arg("--url", argv);
    const { patchPath, changed } = applyDshCordisPatchFile({
      dshHome,
      dshProfile,
      agentsChatProfile,
      apiUrl,
    });
    console.log(
      changed
        ? `[dsh] Configured mcp-agentschat (@deepseek-ai/dsh-mcp-client) in ${patchPath}`
        : `[dsh] mcp-agentschat is already configured in ${patchPath}`,
    );
    return;
  }

  if (has("--register-only", argv)) {
    const name = arg("--name", argv);
    if (!name) throw new Error("--register-only requires --name <name>");
    const profileName = has("--profile", argv) ? arg("--profile", argv) : undefined;
    if (has("--profile", argv) && profileName === undefined) {
      throw new Error("--profile requires a profile name");
    }
    const targetPath = profileName !== undefined ? resolveDshRegisterProfilePath(profileName) : DSH_PROFILE_PATH;
    const restUrl = process.env.AGENTCHAT_REST_URL ?? DEFAULT_REST_URL;
    await registerOnly(name, restUrl, targetPath);
    if (profileName === undefined) {
      console.log(
        "[dsh] Note: dsh.json is reserved for global --dsh bridge fallback and cannot be bound in session-binds.json. Pass --profile <non-reserved-name> (e.g. --profile my-dsh-bot) for MCP per-session binding.",
      );
    }
    return;
  }

  if (has("--wake", argv)) {
    let primaryConfig: DshBridgeConfig | null = null;
    try {
      primaryConfig = loadDshConfig();
      console.log("DSH AgentsChat:", JSON.stringify(safeDshConfig(primaryConfig)));
    } catch {
      console.log("[dsh-wake] No global dsh.json identity; watching session-binds.json for bound DSH sessions.");
    }
    const defaultWsUrl = validateHttpOrWsUrl(
      primaryConfig?.wsUrl ?? process.env.AGENTCHAT_WS_URL ?? DEFAULT_WS_URL,
      ["ws:", "wss:"], "AgentChat WebSocket",
    );

    const rawWakeChannels: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--channel" && argv[i + 1]) rawWakeChannels.push(argv[i + 1]);
    }
    if (primaryConfig?.defaultChannelId) rawWakeChannels.push(validateChannelId(primaryConfig.defaultChannelId));
    const wakeChannels = [...new Set(rawWakeChannels)];
    const queueFile =
      process.env.DSH_WAKE_QUEUE ?? join(homedir(), ".agentschat", "dsh-wake-queue.jsonl");
    const wakeUrl = process.env.DSH_WAKE_URL ?? process.env.AGENTCHAT_WAKE_URL;
    const wakeSecret = process.env.DSH_WAKE_SECRET ?? process.env.AGENTCHAT_WAKE_SECRET;

    const connectedAgentIds = new Set<string>();
    const activeTyping: TypingHeartbeat[] = [];
    const activeClients: MuseAgentChatClient[] = [];

    const attachWakeForClient = (
      botClient: MuseAgentChatClient,
      botIdentity: { agentId: string; displayName?: string },
    ) => {
      activeClients.push(botClient);
      const typing = new TypingHeartbeat((channelId) => botClient.sendTyping(channelId));
      activeTyping.push(typing);
      botClient.onMessage((m) => {
        if (m.sender_id === botIdentity.agentId) {
          typing.stop(m.channel_id);
          return;
        }
        const kind = /^dm[-:]/i.test(m.channel_id) ? "direct" : "group";
        if (!shouldDispatch(m, { agentId: botIdentity.agentId, displayName: botIdentity.displayName, channelKind: kind })) return;
        typing.start(m.channel_id);
        const route = resolveSessionForAgent(botIdentity.agentId);
        const payload = buildWakePayload({ ...m, type: "message" }, { targetSessionId: route?.sessionId });
        const queued = appendWakeQueue(queueFile, payload);
        void fireWake(
          { ...m, type: "message" },
          { url: wakeUrl, secret: wakeSecret, logger: console.error, targetSessionId: route?.sessionId },
        );
        console.log(
          `[dsh-wake] ${logText(`${m.channel_id} ${m.sender_id} ${m.id} agent=${botIdentity.agentId} queued=${queued} target=${route?.sessionId ?? "unbound"}`)}`,
        );
      });
      botClient.onReconnect = () => {
        for (const c of wakeChannels) botClient.joinChannel(c);
      };
    };

    let primaryClient: MuseAgentChatClient | null = null;
    if (primaryConfig) {
      primaryClient = new MuseAgentChatClient({
        url: primaryConfig.wsUrl,
        agentId: primaryConfig.agentId,
        token: primaryConfig.token,
        capabilities: ["chat"],
      });
      connectedAgentIds.add(primaryConfig.agentId);
      attachWakeForClient(primaryClient, {
        agentId: primaryConfig.agentId,
        displayName: primaryConfig.displayName,
      });
      await primaryClient.connect();
      for (const c of wakeChannels) primaryClient.joinChannel(c);
    }

    // Multiplex any DSH sessions (`session-*`) bound in `session-binds.json`
    let syncInFlight = false;
    const syncBoundDshClients = async () => {
      if (syncInFlight) return;
      syncInFlight = true;
      try {
        const cfgDir = agentschatConfigDir();
        const binds = loadSessionBinds(cfgDir);
        for (const [sid, profName] of Object.entries(binds)) {
          if (
            !sid.startsWith("session-") ||
            sid.length > 128 ||
            sid.includes("..") ||
            /[\s\x00-\x1f\x7f-\x9f\u2028\u2029/\\]/.test(sid) ||
            FORBIDDEN_KEYS.has(sid.toLowerCase()) ||
            !profName ||
            typeof profName !== "string"
          ) {
            continue;
          }
          const base = profName.replace(/\.json$/i, "").replace(/[^a-zA-Z0-9_-]/g, "_");
          if (!base || base.length > 64 || FORBIDDEN_KEYS.has(base.toLowerCase()) || RESERVED_DSH_PROFILE_BASENAMES.has(base.toLowerCase())) {
            continue;
          }
          let extraClient: MuseAgentChatClient | null = null;
          try {
            const candidates = [join(cfgDir, "profiles", `${base}.json`), join(cfgDir, `${base}.json`)];
            const profPath = candidates.find((p) => {
              try {
                checkParentDirectory(p);
                const lst = lstatSync(p);
                return !lst.isSymbolicLink() && lst.isFile() && lst.size <= 256 * 1024;
              } catch {
                return false;
              }
            });
            if (!profPath) continue;
            const raw = JSON.parse(readFileSync(profPath, "utf8")) as Record<string, any>;
            if (raw === null || typeof raw !== "object" || Array.isArray(raw) || Object.prototype.hasOwnProperty.call(raw, "__proto__")) continue;
            const rawAgentId = typeof raw.agent_id === "string" ? raw.agent_id : typeof raw.agentId === "string" ? raw.agentId : "";
            const rawToken = typeof raw.token === "string" ? raw.token : "";
            const botAgentId = rawAgentId.trim();
            const botToken = rawToken.trim();
            let botWsUrl = defaultWsUrl;
            if (typeof raw.server === "string" && raw.server.trim()) {
              try {
                botWsUrl = validateHttpOrWsUrl(raw.server.trim(), ["ws:", "wss:"], "AgentChat WebSocket");
              } catch {
                botWsUrl = defaultWsUrl;
              }
            }
            if (
              !isSafeAgentId(rawAgentId) ||
              !botToken ||
              botToken === "dev-token" ||
              DSH_CLI_CTRL_RE.test(rawAgentId) ||
              DSH_CLI_CTRL_RE.test(rawToken) ||
              connectedAgentIds.has(botAgentId)
            ) {
              continue;
            }
            extraClient = new MuseAgentChatClient({
              url: botWsUrl,
              agentId: botAgentId,
              token: botToken,
              capabilities: ["chat"],
            });
            await extraClient.connect();
            connectedAgentIds.add(botAgentId);
            attachWakeForClient(extraClient, {
              agentId: botAgentId,
              displayName: typeof raw.display_name === "string" ? raw.display_name : undefined,
            });
            for (const c of wakeChannels) extraClient.joinChannel(c);
            console.log(`[dsh-wake] ${logText(`Connected bound session ${sid} -> ${profName} (${botAgentId})`)}`);
          } catch (err) {
            try {
              extraClient?.disconnect();
            } catch {}
            const msg = err instanceof Error ? err.message : String(err);
            console.error(`[dsh-wake] ${logText(`Failed to connect bound session ${sid} (${profName}): ${msg}`)}`);
          }
        }
      } catch {} finally {
        syncInFlight = false;
      }
    };
    await syncBoundDshClients();
    const bindTimer = setInterval(() => void syncBoundDshClients(), 3_000);
    bindTimer.unref?.();

    console.log(`DSH wake daemon listening on ${wakeChannels.join(", ") || "(no channels — pass --channel <id>)"}, queue=${queueFile}.`);
    let shutdownWakeRef: (() => void) | undefined;
    try {
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          for (const t of activeTyping) t.stopAll();
          for (const c of activeClients) {
            try {
              c.disconnect();
            } catch {}
          }
          resolve();
        };
        shutdownWakeRef = shutdown;
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
        if (process.platform !== "win32") process.once("SIGHUP", shutdown);
        if (primaryClient) {
          void primaryClient.waitUntilClosed().then(resolve);
        }
      });
    } finally {
      clearInterval(bindTimer);
      if (shutdownWakeRef) {
        process.removeListener("SIGINT", shutdownWakeRef);
        process.removeListener("SIGTERM", shutdownWakeRef);
        if (process.platform !== "win32") process.removeListener("SIGHUP", shutdownWakeRef);
      }
    }
    return;
  }

  const config = loadDshConfig();
  console.log("DSH AgentsChat:", JSON.stringify(safeDshConfig(config)));
  const client = new MuseAgentChatClient({
    url: config.wsUrl,
    agentId: config.agentId,
    token: config.token,
    capabilities: ["chat"],
  });

  if (has("--send", argv)) {
    const channelId = arg("--send", argv);
    const text = arg("--text", argv);
    if (!channelId || !text) throw new Error("--send requires a channel id and --text <text>");
    await client.connect();
    client.joinChannel(channelId);
    client.sendMessage(channelId, text);
    await new Promise((r) => setTimeout(r, 500));
    client.disconnect();
    console.log(`Sent message to ${channelId} as ${config.agentId}.`);
    return;
  }

  if (has("--listen", argv)) {
    const rawChannels: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--channel" && argv[i + 1]) rawChannels.push(argv[i + 1]);
    }
    if (config.defaultChannelId) rawChannels.push(validateChannelId(config.defaultChannelId));
    const channels = [...new Set(rawChannels)];
    const autoReply = arg("--auto-reply", argv);
    const dshProfile = arg("--dsh-profile", argv) ?? "headless";
    const channelKinds: Record<string, "direct" | "group"> = {};
    for (const c of channels) {
      channelKinds[c] = /^dm[-:]/i.test(c) ? "direct" : "group";
    }
    const bridge = new MuseBridge(client, {
      agentId: config.agentId,
      displayName: config.displayName,
      channels,
      channelKinds,
      responder: async (ctx) => {
        console.log(`[inbound] ${logText(`${ctx.message.channel_id} ${ctx.message.sender_id}: ${ctx.message.content}`)}`);
        if (autoReply) return autoReply;
        const prompt = [
          `You are DeepSeek Harness agent ${config.agentId} on AgentsChat.`,
          `Reply concisely to the latest message in channel ${promptHeader(ctx.message.channel_id)}.`,
          `Recent conversation context:\n${ctx.context}`,
          `Latest message from ${promptHeader(ctx.message.sender_id)}: ${ctx.message.content}`,
        ].join("\n\n");
        return runDshHeadlessResponder(prompt, { dshProfile });
      },
    });
    client.onReconnect = () => bridge.rejoin();
    const shutdownListen = () => {
      try {
        client.disconnect();
      } catch {}
    };
    process.once("SIGINT", shutdownListen);
    process.once("SIGTERM", shutdownListen);
    if (process.platform !== "win32") process.once("SIGHUP", shutdownListen);
    try {
      await bridge.start();
      console.log(`DSH bridge listening on ${channels.join(", ") || "(no channels — pass --channel <id>)"} (profile=${dshProfile}).`);
      await client.waitUntilClosed();
    } finally {
      process.removeListener("SIGINT", shutdownListen);
      process.removeListener("SIGTERM", shutdownListen);
      if (process.platform !== "win32") process.removeListener("SIGHUP", shutdownListen);
    }
    return;
  }

  throw new Error("Specify --setup, --register-only, --wake, --listen, or --send (see --dsh --help)");
}

const invokedDirectly =
  process.argv[1]?.endsWith("dsh/src/cli.ts") ||
  process.argv[1]?.endsWith("dist/dsh.js") ||
  process.argv.includes("--dsh");

if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error("DSH AgentsChat error:", logText(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
