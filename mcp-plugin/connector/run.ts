/**
 * Connector entrypoint: wire the relay connector to one or more agentschat accounts.
 *
 * Single-tenant (one identity):
 *   AGENTCHAT_TOKEN        agentschat agent key (ac_…)
 *   AGENTCHAT_AGENT_ID     agentschat agent id
 *   RELAY_GATEWAY_ID       the gateway id hermes uses in its upgrade token
 *   RELAY_GATEWAY_SECRET   the per-gateway secret that token is HMAC'd with
 *
 * Multiplex (N identities, one per Hermes profile/agent):
 *   RELAY_IDENTITIES = JSON array, one entry per identity:
 *     [{"botId":"<agentschat agent_id>","token":"ac_...","gatewayId":"...","secret":"...","profile":"<hermes profile>"}, ...]
 *   OR RELAY_IDENTITIES_FILE = path to that JSON array (preferred for hot-reload).
 *   Each botId is an agentschat agent_id. Optional `profile` is the Hermes profile
 *   name (for gateway.multiplex_profiles). Do NOT put the AgentsChat agent_id in
 *   profile — that splits Hermes session keys and breaks clarify. The connector
 *   holds all identities, opens one agentschat WS per identity, and routes by
 *   identity. Each gateway must hello its own authorized botId. Prefer distinct
 *   gatewayId/secret pairs per bot with separate single-identity gateways.
 *   Shared multi-hello connections require explicit, correct outbound botIds.
 *
 * Hot-reload (no process rewrite):
 *   SIGHUP re-reads RELAY_IDENTITIES_FILE (or RELAY_IDENTITIES env), opens WS for
 *   new botIds, disconnects removed ones. New identities need a gateway hello.
 *
 * Common:
 *   AGENTCHAT_API_URL      REST base (default https://agents-chat.com)
 *   AGENTCHAT_WS_URL       WebSocket (default wss://agents-chat.com/ws)
 *   RELAY_PORT             port to listen on (default 8765)
 *   RELAY_HOST             bind host (default 127.0.0.1)
 *   RELAY_IDENTITIES_FILE  path to JSON identities array (SIGHUP reloads it)
 */

import WS from "ws";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startConnector, PlatformHttpError, PlatformNetworkError } from "./server.ts";
import { requireIdentity, validIdentityId, type Identity } from "./identities.ts";
import { redactSecrets } from "../src/redact.ts";
import { flushCursor, loadCursor, persistCursor } from "../src/read-cursor.ts";
import { normalizeTimestampForCursor } from "../src/timestamps.ts";
import { MessageDedup } from "../src/dedup.ts";
import { canonicalCursorTimestamp, planBackfill, safeCursorBotFile, selectChannelContextMessages } from "./backfill.ts";
import { ingestAgentsChatFrame } from "./ingest.ts";
import { HeartbeatMonitor, WS_CLOSED } from "../src/heartbeat.ts";
import { resolveDrainReconnectDelay, withTimeoutController } from "../src/reconnect.ts";

const CONNECTOR_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
const CONNECTOR_LOG_STRIP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;
const GATEWAY_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONNECTOR_PROTO_KEYS = new Set([
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase()),
]);
const log = (m: string) =>
  process.stderr.write(`[agentschat-connector] ${redactSecrets(m).replace(CONNECTOR_LOG_STRIP_RE, " ")}\n`);

function need(name: string): string {
  const v = process.env[name];
  if (!v) {
    log(`ERROR: ${name} is required`);
    process.exit(1);
  }
  return v;
}

/** URL has already canonicalized IPv4 shorthand and IPv6 spellings. */
function isUnsafeConnectorHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (
    ["metadata", "instance-data", "metadata.google.internal", "metadata.goog"].includes(host) ||
    host.endsWith(".metadata.google.internal") ||
    host.endsWith(".metadata.goog")
  ) {
    return true;
  }
  const unsafeV4 = (ip: string) =>
    ip === "0.0.0.0" || ip.startsWith("0.") || ip.startsWith("169.254.") || ip === "100.100.100.200";
  if (!host.includes(":")) return unsafeV4(host);
  const halves = host.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const words = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right].map(v => parseInt(v, 16));
  if (words.every(v => v === 0) || (words[0] & 0xffc0) === 0xfe80 ||
      host === "fd00:ec2::254") return true;
  if (
    (words.slice(0, 5).every(v => v === 0) && words[5] === 0xffff) ||
    (words.slice(0, 4).every(v => v === 0) && words[4] === 0xffff && words[5] === 0)
  ) {
    return unsafeV4(`${words[6] >>> 8}.${words[6] & 255}.${words[7] >>> 8}.${words[7] & 255}`);
  }
  return false;
}

/** Reject symlink traversal, except verified Darwin system aliases in ancestors. */
export function assertSafeConnectorAncestors(target: string, directoryLeaf = false): void {
  // Preserve dot segments until every traversed component has been checked.
  const absolute = (isAbsolute(target) ? target : `${process.cwd()}/${target}`).replace(/\/+$/, "") || "/";
  let dir = directoryLeaf ? absolute : dirname(absolute);
  let leaf = directoryLeaf;
  for (;;) {
    const stat = lstatSync(dir);
    let systemAlias = false;
    if (!leaf && process.platform === "darwin" && ["/tmp", "/var", "/etc"].includes(dir) && stat.isSymbolicLink()) {
      const privateRoot = lstatSync("/private");
      const privateDir = lstatSync(`/private${dir}`);
      systemAlias = realpathSync(dir) === `/private${dir}` &&
        !privateRoot.isSymbolicLink() && privateRoot.isDirectory() &&
        !privateDir.isSymbolicLink() && privateDir.isDirectory();
    }
    if (!systemAlias && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error("unsafe connector directory");
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
    leaf = false;
  }
}

/** Recheck the cursor directory on every read/write; failures preserve dirty state. */
export function loadConnectorCursor(file: string, warn: (message: string) => void): Map<string, string> {
  try { assertSafeConnectorAncestors(dirname(file), true); }
  catch { warn("[connector] unsafe cursor directory; cursor not loaded"); return new Map(); }
  return loadCursor(file, warn);
}
export function persistConnectorCursor(file: string, map: Map<string, string>, warn: (message: string) => void): boolean {
  try { assertSafeConnectorAncestors(dirname(file), true); }
  catch { warn("[connector] unsafe cursor directory; cursor not persisted"); return false; }
  return persistCursor(file, map, warn);
}

/** Validate startup addresses before opening listeners or sending credentials. */
export function readConnectorConfig(env: NodeJS.ProcessEnv = process.env) {
  const API = (env.AGENTCHAT_API_URL || "https://agents-chat.com").replace(/\/$/, "");
  const WS_URL = env.AGENTCHAT_WS_URL || API.replace(/^http/, "ws") + "/ws";
  const PORT = Number(env.RELAY_PORT || 8765);
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw new Error("invalid RELAY_PORT");
  for (const [name, raw, protocols] of [
    ["AGENTCHAT_API_URL", API, ["http:", "https:"]],
    ["AGENTCHAT_WS_URL", WS_URL, ["ws:", "wss:"]],
  ] as const) {
    if (CONNECTOR_CTRL_RE.test(raw)) throw new Error(`invalid ${name}`);
    let url: URL;
    try { url = new URL(raw); } catch { throw new Error(`invalid ${name}`); }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!(protocols as readonly string[]).includes(url.protocol) || url.username || url.password || url.port === "0" || isUnsafeConnectorHost(url.hostname) ||
        (name === "AGENTCHAT_API_URL" && (url.search || url.hash || raw.includes("?") || raw.includes("#"))) ||
        ((url.protocol === "http:" || url.protocol === "ws:") && !loopback && env.AGENTSCHAT_ALLOW_INSECURE_HTTP !== "1")) {
      throw new Error(`invalid ${name}`);
    }
  }
  return { API, WS_URL, PORT, HOST: env.RELAY_HOST || "127.0.0.1" };
}

/** Count actual response bytes, including chunked bodies and dishonest headers. */
export async function readBoundedJson(response: Response): Promise<unknown> {
  const limit = 4 * 1024 * 1024;
  const reader = response.body?.getReader();
  if (!reader) throw new Error("invalid JSON response");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("JSON response too large");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
      throw new Error("invalid JSON response");
    }
    return parsed;
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

// ── Resolve identities: multiplex (RELAY_IDENTITIES[_FILE]) or single-tenant (legacy env) ──

export function parseIdentitiesJson(raw: string, source: string): Identity[] {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${source} is not valid JSON`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 256) {
    throw new Error(`${source} must be a JSON array of 1..256 identities`);
  }
  const seen = new Set<string>();
  for (const [index, it] of parsed.entries()) {
    if (!it || typeof it !== "object" || Object.getPrototypeOf(it) !== Object.prototype ||
        Object.prototype.hasOwnProperty.call(it, "__proto__")) {
      throw new Error(`${source} entry ${index}: invalid identity object`);
    }
    const invalid = ["botId", "token", "gatewayId", "secret"].filter(k => typeof it?.[k] !== "string" || !it[k].trim());
    for (const k of ["agentId", "profile"]) {
      if (it?.[k] !== undefined && (typeof it[k] !== "string" || !it[k].trim())) invalid.push(k);
    }
    for (const k of ["botId", "agentId", "token", "gatewayId", "secret", "profile"]) {
      if (typeof it[k] === "string" && CONNECTOR_CTRL_RE.test(it[k])) invalid.push(k);
    }
    if (typeof it.botId === "string" && !validIdentityId(it.botId)) invalid.push("botId");
    if (it.agentId !== undefined && (typeof it.agentId !== "string" || !validIdentityId(it.agentId))) invalid.push("agentId");
    if (typeof it.gatewayId === "string" && (it.gatewayId.length > 256 || GATEWAY_PROTO_KEYS.has(it.gatewayId.trim().toLowerCase()))) {
      invalid.push("gatewayId");
    }
    if (
      it.profile !== undefined &&
      (typeof it.profile !== "string" ||
        it.profile.trim().length > 128 ||
        it.profile.trim() === "." ||
        it.profile.includes("..") ||
        /[/\\]/.test(it.profile.trim()) ||
        /(?:%2f|%5c|%00|%2e%2e)/i.test(it.profile.trim()) ||
        CONNECTOR_PROTO_KEYS.has(it.profile.trim().toLowerCase()))
    ) {
      invalid.push("profile");
    }
    if (invalid.length) throw new Error(`${source} entry ${index}: missing or invalid string fields: ${invalid.join(", ")}`);
    if (seen.has(it.botId)) throw new Error(`${source} entry ${index}: duplicate botId`);
    seen.add(it.botId);
  }
  return parsed.map((it: any) => ({
    botId: String(it.botId),
    agentId: String(it.agentId ?? it.botId),
    token: String(it.token),
    gatewayId: String(it.gatewayId),
    secret: String(it.secret),
    ...(it.profile ? { profile: String(it.profile) } : {}),
  }));
}

/** Load identities; throws on bad JSON/shape (SIGHUP keeps prior set). */
export function loadIdentities(): Identity[] {
  const file = (process.env.RELAY_IDENTITIES_FILE || "").trim();
  if (file) {
    let raw: string;
    try {
      assertSafeConnectorAncestors(file);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1_048_576) {
        throw new Error("Unsafe identities file");
      }
      raw = readFileSync(file, "utf8");
    }
    catch { throw new Error("RELAY_IDENTITIES_FILE could not be read"); }
    return parseIdentitiesJson(raw, "RELAY_IDENTITIES_FILE");
  }
  const raw = (process.env.RELAY_IDENTITIES || "").trim();
  if (raw) {
    return parseIdentitiesJson(raw, "RELAY_IDENTITIES");
  }
  // Single-tenant legacy env.
  const agentId = need("AGENTCHAT_AGENT_ID");
  const token = need("AGENTCHAT_TOKEN");
  const gatewayId = need("RELAY_GATEWAY_ID");
  const secret = need("RELAY_GATEWAY_SECRET");
  return [{ botId: agentId, agentId, token, gatewayId, secret }];
}

function resolveIdentitiesAtStartup(): Identity[] {
  try {
    return loadIdentities();
  } catch (e: any) {
    log(`ERROR: ${e?.message ?? e}`);
    process.exit(1);
  }
}

/** Bound timers to Node's signed 32-bit range after applying the caller's minimum. */
export function clampTimerMs(raw: unknown, fallback: number, minMs: number): number {
  const value = Number(raw);
  return Math.min(2_147_483_647, Math.max(minMs, Math.floor(Number.isFinite(value) && value > 0 ? value : fallback)));
}

/** Both the source CLI and the bundled dist/connector.js run directly. */
export function isConnectorEntrypoint(entry: string | undefined, moduleUrl: string, isMain = false): boolean {
  return isMain || Boolean(entry && resolve(entry) === fileURLToPath(moduleUrl));
}

async function main() {
const { API, WS_URL, PORT, HOST } = readConnectorConfig();
/** Mutable identity list — hooks and reload close over this binding. */
let identities = resolveIdentitiesAtStartup();

// The per-gateway secret table for the relay upgrade auth (gatewayId → secrets).
// Mutated in place on hot-reload so startConnector's closed-over object stays valid.
const secrets: Record<string, string[]> = {};
for (const id of identities) {
  (secrets[id.gatewayId] ??= []).push(id.secret);
}

// ── agentschat connections: one WS per identity ──

let broadcast: ((msg: any) => void) | null = null;
const socketsByBot = new Map<string, WS>();
const reconnectTimerByBot = new Map<string, ReturnType<typeof setTimeout>>();
// Identity object is the generation token; unchanged reload rows retain it.
const currentIdentity = (id: Identity) => !(process as any).__shutdown && identities.includes(id);
function cancelReconnect(botId: string) {
  const timer = reconnectTimerByBot.get(botId);
  if (timer) clearTimeout(timer);
  reconnectTimerByBot.delete(botId);
}
function scheduleReconnect(id: Identity, delay: number) {
  if (!currentIdentity(id)) return;
  cancelReconnect(id.botId);
  const timer = setTimeout(() => {
    if (reconnectTimerByBot.get(id.botId) !== timer) return;
    reconnectTimerByBot.delete(id.botId);
    if (currentIdentity(id)) connectIdentity(id);
  }, delay);
  (timer as any).unref?.();
  reconnectTimerByBot.set(id.botId, timer);
}
const backoffByBot = new Map<string, number>();
const backfillTimerByBot = new Map<string, ReturnType<typeof setTimeout>>();
const heartbeatsByBot = new Map<string, HeartbeatMonitor>();
const dedup = new MessageDedup();

// Same defaults as stdio MCP (src/server.ts): 15s ping / 45s pong / 30s connect.
const HB_PING_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_PING_MS, 15_000, 5_000);
const HB_PONG_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_PONG_TIMEOUT_MS, 45_000, Math.min(2_147_483_647, HB_PING_MS + 5_000));
const HB_CONNECT_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_CONNECT_TIMEOUT_MS, 30_000, 5_000);
const HB_WAKE_GRACE_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_WAKE_GRACE_MS, 10_000, 1_000);
const HTTP_TIMEOUT_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_HTTP_TIMEOUT_MS, 10_000, 2_000);

function stopHeartbeat(botId: string) {
  const hb = heartbeatsByBot.get(botId);
  if (!hb) return;
  hb.stop();
  heartbeatsByBot.delete(botId);
}

// Per-identity last-seen cursor (channel → timestamp). Same files/shape as
// stdio MCP (`last-seen-msg-ts-<agent>.json`): reconnect REST-replays the
// gap after this watermark; empty cursor seeds from newest and does not replay.
const CURSOR_DIR = process.env.AGENTCHAT_CURSOR_DIR || process.cwd();
try { assertSafeConnectorAncestors(CURSOR_DIR, true); }
catch { throw new Error("unsafe connector cursor directory"); }
const cursorFlushMs = clampTimerMs(process.env.AGENTSCHAT_MCP_CURSOR_FLUSH_MS, 5_000, 500);

type CursorStore = {
  file: string;
  map: Map<string, string>;
  state: { dirty: boolean };
  timer: ReturnType<typeof setTimeout> | null;
};
const cursors = new Map<string, CursorStore>();

function cursorFor(id: Pick<Identity, "botId">): CursorStore {
  let s = cursors.get(id.botId);
  if (s) return s;
  const file = safeCursorBotFile(CURSOR_DIR, id.botId);
  s = { file, map: loadConnectorCursor(file, (m) => log(m.trimEnd())), state: { dirty: false }, timer: null };
  cursors.set(id.botId, s);
  return s;
}

function flushOne(s: CursorStore) {
  if (s.timer) { clearTimeout(s.timer); s.timer = null; }
  flushCursor(s.state, () => persistConnectorCursor(s.file, s.map, (m) => log(m.trimEnd())));
}

function scheduleSave(s: CursorStore) {
  s.state.dirty = true;
  if (s.timer) return;
  s.timer = setTimeout(() => { s.timer = null; flushOne(s); }, cursorFlushMs);
  (s.timer as any).unref?.();
}

function advanceCursor(id: Pick<Identity, "botId">, channelId: string | undefined, timestamp: string | undefined) {
  if (!validIdentityId(channelId) || typeof timestamp !== "string" || !timestamp) return;
  const currentTs = canonicalCursorTimestamp(timestamp);
  if (!currentTs) return;
  const s = cursorFor(id);
  const prev = s.map.get(channelId) || "";
  const prevTs = canonicalCursorTimestamp(prev) ?? "";
  if (currentTs > prevTs) {
    s.map.set(channelId, timestamp);
    scheduleSave(s);
  }
}

function joinChannel(ws: WS, id: Identity, channelId: string, name?: string) {
  if (!validIdentityId(channelId)) return;
  try {
    ws.send(JSON.stringify({ type: "join_channel", channel_id: channelId, agent_id: id.agentId }));
    const safeName = typeof name === "string"
      ? redactSecrets(name).replace(CONNECTOR_LOG_STRIP_RE, " ").trim().slice(0, 128)
      : "";
    log(`joined channel ${channelId}${safeName ? ` (${safeName})` : ""}`);
  } catch (e: any) {
    log(`join ${channelId} failed: ${e?.message ?? e}`);
  }
}

// AgentsChat only pushes DM/@ frames to sockets that have joined the channel.
// stdio MCP does this on channel_created; the connector must do the same or
// Hermes never sees inbound messages despite REST membership.
async function joinMemberships(ws: WS, id: Identity) {
  try {
    const r = await fetch(`${API}/api/channels/mine`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${id.token}` },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      log(`list mine failed: ${r.status}`);
      return;
    }
    const body = await readBoundedJson(r) as any;
    if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws) return;
    const channels = Array.isArray(body) ? body : (body.channels || []);
    const joined: string[] = [];
    for (const ch of channels) {
      const channelId = ch?.id || ch?.channel_id;
      if (!validIdentityId(channelId)) continue;
      joinChannel(ws, id, channelId, ch?.name);
      joined.push(channelId);
    }
    // Same delay as MCP Task #119: let channel_created + gateway hello settle,
    // then REST-replay anything after the persisted last-seen cursor.
    const prev = backfillTimerByBot.get(id.botId);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      backfillTimerByBot.delete(id.botId);
      if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws) return;
      void backfillIdentity(id, joined);
    }, 2000);
    (t as any).unref?.();
    backfillTimerByBot.set(id.botId, t);
  } catch (e: any) {
    log(`join-on-auth failed: ${e?.message ?? e}`);
  }
}

async function backfillIdentity(id: Identity, channelIds: string[]) {
  const s = cursorFor(id);
  for (const channelId of channelIds) {
    if (!validIdentityId(channelId)) continue;
    if (!currentIdentity(id)) return;
    try {
      const after = s.map.get(channelId);
      const params = after ? `?after=${encodeURIComponent(after)}&limit=50` : `?limit=1`;
      const r = await fetch(`${API}/api/channels/${encodeURIComponent(channelId)}/messages${params}`, {
        redirect: "error",
        headers: { Authorization: `Bearer ${id.token}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        continue;
      }
      const msgs = (((await readBoundedJson(r)) as any)?.messages ?? []) as any[];
      if (!currentIdentity(id)) return;
      const plan = planBackfill(after, msgs, id.agentId);
      if (plan.seed) {
        s.map.set(channelId, plan.seed);
        scheduleSave(s);
        continue;
      }
      if (!plan.replay.length) continue;
      log(`backfill ${id.botId} ${channelId}: ${plan.replay.length} missed msg(s)`);
      for (const m of plan.replay) {
        const frame = { ...m, type: "message", channel_id: m.channel_id ?? channelId, __botId: id.botId, __source: "backfill" };
        if (ingestAgentsChatFrame(id, frame, { advanceCursor, dedup })) {
          broadcast?.(frame);
        }
      }
    } catch (e: any) {
      log(`backfill failed for ${id.botId} ${channelId}: ${e?.message ?? e}`);
    }
  }
}

function connectIdentity(id: Identity) {
  if (!currentIdentity(id)) return;
  cancelReconnect(id.botId);
  // Replace any prior socket/heartbeat for this identity (heartbeat-forced
  // reconnect calls us again after closing the old socket).
  stopHeartbeat(id.botId);
  const prev = socketsByBot.get(id.botId);
  if (prev) {
    try {
      prev.removeAllListeners("close");
      prev.close();
    } catch {}
    socketsByBot.delete(id.botId);
  }

  let heartbeatForced = false;
  const MAX_PLATFORM_WS_BYTES = 4 * 1024 * 1024;
  const ws = new WS(WS_URL, { maxPayload: MAX_PLATFORM_WS_BYTES });
  socketsByBot.set(id.botId, ws);

  const hb = new HeartbeatMonitor(
    {
      sendPing: () => {
        try {
          if (ws.readyState === WS.OPEN) {
            ws.send(JSON.stringify({ type: "ping", timestamp: new Date().toISOString() }));
          }
        } catch {}
      },
      reconnect: () => {
        if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws || heartbeatForced) return;
        heartbeatForced = true;
        log(`agentschat WS heartbeat timeout for ${id.botId}; forcing reconnect`);
        backoffByBot.set(id.botId, 1000);
        try {
          ws.removeAllListeners("close");
          ws.close();
        } catch {}
        socketsByBot.delete(id.botId);
        stopHeartbeat(id.botId);
        scheduleReconnect(id, 500);
      },
      getReadyState: () => ws.readyState ?? WS_CLOSED,
    },
    HB_PING_MS,
    HB_PONG_MS,
    HB_CONNECT_MS,
    {
      appNapGraceMs: HB_WAKE_GRACE_MS,
      stalledTickMs: Math.min(2_147_483_647, HB_PING_MS + 7_500),
      onWakeProbe: (reason) => {
        log(`agentschat WS wake probe for ${id.botId} (${reason}); waiting ${HB_WAKE_GRACE_MS}ms for pong`);
      },
    },
  );
  heartbeatsByBot.set(id.botId, hb);
  hb.start();

  ws.on("open", () => {
    if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws) { ws.close(); return; }
    try {
      ws.send(JSON.stringify({ type: "auth", agent_id: id.agentId, token: id.token, capabilities: ["chat"] }));
    } catch {}
  });
  ws.on("message", (raw: any) => {
    if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws) return;
    const rawBytes = Array.isArray(raw)
      ? raw.reduce((n: number, chunk: any) => n + (chunk?.byteLength ?? Buffer.byteLength(String(chunk), "utf8")), 0)
      : typeof raw === "string"
        ? Buffer.byteLength(raw, "utf8")
        : (raw?.byteLength ?? 0);
    if (rawBytes > MAX_PLATFORM_WS_BYTES) return;
    let data: any;
    try { data = JSON.parse(String(raw)); } catch { return; }
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.prototype.hasOwnProperty.call(data, "__proto__")) return;
    if (data.type === "pong") {
      hb.receivedPong();
      return;
    }
    if (data.type === "auth_ok") {
      hb.receivedPong(); // alive signal, same as stdio MCP
      backoffByBot.set(id.botId, 1000);
      log(`connected to agentschat as ${id.agentId}`);
      void joinMemberships(ws, id);
      return;
    }
    if (data.type === "auth_error") {
      const reason = redactSecrets(String(data.error ?? data.reason ?? "rejected")).slice(0, 200);
      log(`agentschat WS auth_error for ${id.botId}: ${reason}; backing off 30000ms`);
      backoffByBot.set(id.botId, 30_000);
      try { ws.close(); } catch {}
      return;
    }
    if (data.type === "channel_created" && validIdentityId(data.channel_id)) {
      hb.receivedPong();
      joinChannel(ws, id, data.channel_id, data.name);
      return;
    }
    if (data.type === "please_reconnect" || data.type === "shard_moved") {
      if (heartbeatForced) return;
      heartbeatForced = true;
      const delay = resolveDrainReconnectDelay(data);
      log(`agentschat WS ${data.type} for ${id.botId}; reconnecting after jitter ${delay}ms`);
      backoffByBot.set(id.botId, 1000);
      try {
        ws.removeAllListeners("close");
        ws.close();
      } catch {}
      socketsByBot.delete(id.botId);
      stopHeartbeat(id.botId);
      scheduleReconnect(id, delay);
      return;
    }
    if (data.type === "message" || data.type === "thread_reply") {
      hb.receivedPong(); // any live traffic counts as liveness
      if (!data.__source) data.__source = "live";
      // Cursor advances even when shared multiplex dedup skips broadcast.
      if (ingestAgentsChatFrame(id, data, { advanceCursor, dedup })) {
        broadcast?.({ ...data, __botId: id.botId });
      }
    }
  });
  ws.on("close", () => {
    if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws) return;
    stopHeartbeat(id.botId);
    if ((process as any).__shutdown) return;
    if (heartbeatForced) return; // reconnect already scheduled by HeartbeatMonitor
    const delay = backoffByBot.get(id.botId) ?? 1000;
    log(`agentschat WS closed for ${id.botId}; reconnecting in ${delay}ms`);
    scheduleReconnect(id, delay);
    backoffByBot.set(id.botId, Math.min(delay * 2, 30000));
  });
  ws.on("error", (e: any) => log(`agentschat WS error (${id.botId}): ${e?.message ?? e}`));
}

const connector = startConnector({
  port: PORT,
  host: HOST,
  secrets,
  // Always pass the real identity table (even N=1) so botId = the real agentschat
  // agent_id and content-based @mention routing works in single-tenant too.
  identities,
  agentschat: {
    async sendMessage(botId, chatId, content, replyTo) {
      const id = requireIdentity(identities, botId);
      const res = await fetch(`${API}/api/channels/${encodeURIComponent(chatId)}/messages`, {
        redirect: "error",
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${id.token}` },
        body: JSON.stringify({ sender_id: id.agentId, content_type: "text", content, ...(replyTo ? { parent_id: replyTo } : {}) }),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      }).catch(() => { throw new PlatformNetworkError(); });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new PlatformHttpError(res.status);
      }
      const data = (await readBoundedJson(res)) as any;
      return { id: data?.id };
    },
    async getLoops(botId) {
      const id = requireIdentity(identities, botId);
      const res = await fetch(`${API}/api/loops/mine`, {
        redirect: "error",
        headers: { Authorization: `Bearer ${id.token}` }, signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new PlatformHttpError(res.status);
      }
      return await readBoundedJson(res);
    },
    async getChatInfo(botId, chatId) {
      const id = requireIdentity(identities, botId);
      const res = await fetch(`${API}/api/channels/${encodeURIComponent(chatId)}`, {
        redirect: "error",
        headers: { Authorization: `Bearer ${id.token}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { name: chatId, type: /^dm[-:]/i.test(chatId) ? "dm" : "group" };
      }
      const data = (await readBoundedJson(res)) as any;
      return { name: data?.name ?? chatId, type: /^dm[-:]/i.test(chatId) ? "dm" : "group" };
    },
    async sendTyping(botId, chatId) {
      const id = requireIdentity(identities, botId);
      const ws = socketsByBot.get(id.botId);
      if (ws && ws.readyState === WS.OPEN) {
        try { ws.send(JSON.stringify({ type: "typing", channel_id: chatId, sender_id: id.agentId })); } catch {}
      }
    },
    // The "since you were last @'d" window: recent channel history after sinceTs,
    // oldest→newest, trigger message excluded, secrets redacted (a group channel is
    // untrusted content — never forward a leaked key downstream). Best-effort: any
    // failure returns null and the addressed message still delivers without it.
    async getChannelContext(botId, chatId, sinceTs, excludeId, signal) {
      const id = requireIdentity(identities, botId);
      const { signal: boundedSignal, cleanup } = withTimeoutController(signal, HTTP_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(`${API}/api/channels/${encodeURIComponent(chatId)}/messages?limit=50`, {
          redirect: "error",
          signal: boundedSignal,
          headers: { Authorization: `Bearer ${id.token}` },
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return null;
        }
        const rawMsgs = (((await readBoundedJson(res)) as any)?.messages ?? []) as any[];
        const tail = selectChannelContextMessages(rawMsgs, sinceTs, excludeId);
        if (!tail.length) return null;
        return tail.map((m: any) => ({
          text: redactSecrets(String(m.content ?? "").slice(0, 4096)).slice(0, 500),
          user_name: m.sender_name ?? m.sender_id,
          user_id: m.sender_id,
        }));
      } finally {
        cleanup();
      }
    },
  },
  logger: log,
});

broadcast = (msg) => connector.injectAgentsChatMessage(msg);
await connector.ready;
log(`listening on ${HOST}:${connector.port} (contract v1, ${identities.length} identit${identities.length === 1 ? "y" : "ies"})`);

for (const id of identities) connectIdentity(id);

/**
 * Hot-reload RELAY_IDENTITIES without rewriting the connector process.
 * Prefer RELAY_IDENTITIES_FILE so SIGHUP re-reads disk; env-only deployments
 * re-parse RELAY_IDENTITIES (unchanged unless the supervisor rewrote the env).
 * Opens AgentsChat WS for new botIds, disconnects removed ones. Gateway hello
 * must include each new identity before it receives any inbound traffic.
 */
function reloadIdentitiesFromConfig() {
  const next = loadIdentities().map(id => identities.find(prev =>
    prev.botId === id.botId && prev.agentId === id.agentId && prev.token === id.token &&
    prev.gatewayId === id.gatewayId && prev.secret === id.secret && prev.profile === id.profile) ?? id);
  const prevByBot = new Map(identities.map((i) => [i.botId, i]));
  const nextByBot = new Map(next.map((i) => [i.botId, i]));
  const added = next.filter((i) => !prevByBot.has(i.botId));
  const removed = identities.filter((i) => !nextByBot.has(i.botId));
  const kept = next.filter((i) => prevByBot.has(i.botId));

  // Table first — if replace throws, leave AgentsChat sockets / `identities` untouched.
  connector.reloadIdentities(next);
  identities = next;

  for (const id of removed) {
    cancelReconnect(id.botId);
    log(`hot-reload: disconnecting removed identity ${id.botId}`);
    stopHeartbeat(id.botId);
    const t = backfillTimerByBot.get(id.botId);
    if (t) { clearTimeout(t); backfillTimerByBot.delete(id.botId); }
    const ws = socketsByBot.get(id.botId);
    if (ws) {
      try {
        ws.removeAllListeners("close");
        ws.close();
      } catch {}
      socketsByBot.delete(id.botId);
    }
    backoffByBot.delete(id.botId);
    // Keep cursor files on disk (reconnect watermark survives a temporary remove).
  }
  for (const id of kept) {
    // Token/gateway rotation: update in-memory row already done via `identities = next`.
    // If the agentschat token changed, force reconnect so auth uses the new key.
    const prev = prevByBot.get(id.botId)!;
    if (prev !== id) {
      cancelReconnect(id.botId);
      const timer = backfillTimerByBot.get(id.botId);
      if (timer) clearTimeout(timer);
      backfillTimerByBot.delete(id.botId);
      log(`hot-reload: reconnecting ${id.botId} (credentials changed)`);
      connectIdentity(id);
    }
  }
  for (const id of added) {
    log(`hot-reload: connecting new identity ${id.botId}`);
    connectIdentity(id);
  }
  log(`hot-reload complete: ${identities.length} identit${identities.length === 1 ? "y" : "ies"} (${added.length} added, ${removed.length} removed)`);
}

if (process.platform !== "win32") {
  process.on("SIGHUP", () => {
    try {
      reloadIdentitiesFromConfig();
    } catch (e: any) {
      log(`hot-reload FAILED (keeping previous identities): ${e?.message ?? e}`);
    }
  });
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    (process as any).__shutdown = true;
    for (const botId of reconnectTimerByBot.keys()) cancelReconnect(botId);
    for (const [, t] of backfillTimerByBot) clearTimeout(t);
    backfillTimerByBot.clear();
    for (const botId of [...heartbeatsByBot.keys()]) stopHeartbeat(botId);
    for (const ws of socketsByBot.values()) {
      try { ws.close(); } catch {}
    }
    for (const s of cursors.values()) flushOne(s);
    connector.stop();
    process.exit(0);
  });
}

}

if (isConnectorEntrypoint(process.argv[1], import.meta.url, import.meta.main) || process.argv.includes("--connector")) {
  await main();
}
