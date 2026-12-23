#!/usr/bin/env node
import { createRequire } from "node:module";
var __require = /* @__PURE__ */ createRequire(import.meta.url);

// connector/run.ts
import WS from "ws";
import { lstatSync as lstatSync2, readFileSync as readFileSync2, realpathSync as realpathSync2 } from "node:fs";
import { dirname as dirname2, isAbsolute as isAbsolute2, resolve as resolve2 } from "node:path";
import { fileURLToPath } from "node:url";

// connector/server.ts
import { createHash, timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { createServer } from "node:http";
import { WebSocketServer, WebSocket } from "ws";

// connector/auth.ts
import { createHmac, timingSafeEqual } from "node:crypto";
var CLOSE_UNAUTHORIZED = 4401;
function hmacHex(payload, secret) {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}
function verifySignature(payload, sigHex, secrets) {
  if (typeof payload !== "string" || !Array.isArray(secrets))
    return false;
  if (typeof sigHex !== "string" || !/^[0-9a-f]{64}$/i.test(sigHex))
    return false;
  let sigBuf;
  try {
    sigBuf = Buffer.from(sigHex, "hex");
  } catch {
    return false;
  }
  if (sigBuf.length === 0)
    return false;
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length === 0 || secret.length > 8192 || DISALLOWED_TOKEN_PAYLOAD_CTRL_RE.test(secret)) {
      continue;
    }
    const expected = Buffer.from(hmacHex(payload, secret), "hex");
    if (expected.length !== sigBuf.length)
      continue;
    if (timingSafeEqual(sigBuf, expected))
      return true;
  }
  return false;
}
var DISALLOWED_TOKEN_PAYLOAD_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
var PROTOTYPE_PAYLOAD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
var STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
function verifyToken(token, secrets) {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096 || !STRICT_BASE64URL_RE.test(token) || !Array.isArray(secrets)) {
    return null;
  }
  let decoded;
  try {
    const rawBuf = Buffer.from(token, "base64url");
    if (rawBuf.toString("base64url") !== token)
      return null;
    decoded = rawBuf.toString("utf8");
  } catch {
    return null;
  }
  const parts = decoded.split(":");
  if (parts.length < 3)
    return null;
  const sig = parts[parts.length - 1];
  const expText = parts[parts.length - 2];
  if (!/^\d+$/.test(expText))
    return null;
  const exp = Number(expText);
  if (!Number.isSafeInteger(exp) || String(exp) !== expText)
    return null;
  const payload = parts.slice(0, -2).join(":");
  if (DISALLOWED_TOKEN_PAYLOAD_CTRL_RE.test(payload) || PROTOTYPE_PAYLOAD_KEYS.has(payload.toLowerCase())) {
    return null;
  }
  if (exp !== 0 && Math.floor(Date.now() / 1000) > exp)
    return null;
  const signed = `${payload}:${exp}`;
  return verifySignature(signed, sig, secrets) ? payload : null;
}
function verifyUpgradeToken(token, secrets) {
  return verifyToken(token, secrets);
}

// connector/descriptor.ts
var CONTRACT_VERSION = 1;
var AGENTSCHAT_MAX_MESSAGE_LENGTH = 4000;
var SUPPORTED_OPS = ["send", "typing", "get_chat_info"];
var DESCRIPTOR_PROTO_KEYS = new Set([
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())
]);
function buildDescriptor(overrides = {}) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides) || Object.prototype.hasOwnProperty.call(overrides, "__proto__")) {
    throw new Error("invalid descriptor overrides");
  }
  const keys = new Set;
  for (const key of Object.keys(overrides)) {
    const trimmed = key.trim();
    if (!trimmed || DESCRIPTOR_PROTO_KEYS.has(trimmed.toLowerCase()) || keys.has(trimmed))
      throw new Error("invalid or duplicate descriptor override key");
    keys.add(trimmed);
  }
  if ([...keys].some((key) => !Object.hasOwn(overrides, key))) {
    throw new Error("descriptor override keys must not contain surrounding whitespace");
  }
  const resolvedOps = Array.isArray(overrides.supported_ops) ? [...overrides.supported_ops] : [...SUPPORTED_OPS];
  return {
    contract_version: CONTRACT_VERSION,
    platform: "agentschat",
    label: "AgentsChat",
    max_message_length: AGENTSCHAT_MAX_MESSAGE_LENGTH,
    supports_draft_streaming: false,
    supports_edit: false,
    supports_threads: false,
    markdown_dialect: "markdown",
    len_unit: "chars",
    emoji: "\uD83E\uDD16",
    pii_safe: false,
    platform_hint: "AgentsChat named skills are reusable instructions. When explicitly asked to execute a skill by name, load it with the host's skill_view (use skills_list to discover it), AgentsChat MCP load_skill({skill_id:name}), or read skills/<name>/SKILL.md from the installed AgentsChat MCP package in this runtime. Report a missing loader or skill; do not pretend it ran. Keep skill text out of chat and keep replies in the originating chat.",
    ...overrides,
    supported_ops: resolvedOps
  };
}

// connector/normalize.ts
function toWireEvent(msg, platform = "agentschat") {
  if (!msg || typeof msg !== "object")
    return null;
  const content = typeof msg.content === "string" ? msg.content : "";
  if (content === "__typing__")
    return null;
  const metadata = (value) => typeof value === "string" ? value.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, "") : undefined;
  const chatId = metadata(msg.channel_id) ?? "";
  if (!chatId)
    return null;
  const isDm = /^dm[-:]/i.test(chatId);
  return {
    text: content,
    message_type: "text",
    message_id: metadata(msg.id),
    reply_to_message_id: metadata(msg.reply_to ?? msg.parent_id),
    source: {
      platform,
      chat_id: chatId,
      chat_type: isDm ? "dm" : "group",
      chat_name: chatId,
      user_id: metadata(msg.sender_id),
      user_name: metadata(msg.sender_name ?? msg.sender_id),
      thread_id: null
    }
  };
}
var LOOP_TICK_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
function hasOwnProto(value) {
  return Boolean(value && typeof value === "object" && Object.prototype.hasOwnProperty.call(value, "__proto__"));
}
function serverLoopTick(msg) {
  if (!msg || typeof msg !== "object" || hasOwnProto(msg))
    return null;
  const meta = msg.meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || hasOwnProto(meta) || meta.kind !== "loop_tick" || typeof msg.id !== "string" || !msg.id || LOOP_TICK_CTRL_RE.test(msg.id) || typeof msg.channel_id !== "string" || !msg.channel_id || LOOP_TICK_CTRL_RE.test(msg.channel_id) || typeof msg.sender_id !== "string" || !msg.sender_id || LOOP_TICK_CTRL_RE.test(msg.sender_id) || msg.sender_type !== "agent" || msg.content_type !== "text" || typeof msg.timestamp !== "string" || !Number.isFinite(Date.parse(msg.timestamp)) || typeof meta.loop_id !== "string" || !/^loop_[a-zA-Z0-9_-]+$/.test(meta.loop_id) || typeof meta.prompt !== "string" || !meta.prompt.trim() || meta.prompt.length > 4000 || !Number.isSafeInteger(meta.interval_ms) || meta.interval_ms < 60000 || meta.interval_ms > 86400000 || !Number.isSafeInteger(meta.next_tick_ms) || meta.next_tick_ms <= meta.interval_ms || meta.expires_at !== null || msg.content !== `(loop tick — ${meta.prompt})`)
    return null;
  return meta;
}
function matchesLiveLoop(msg, agentId, response) {
  const tick = serverLoopTick(msg);
  if (!tick || msg.sender_id !== agentId)
    return false;
  if (!response || typeof response !== "object" || Array.isArray(response) || hasOwnProto(response))
    return false;
  const rows = response?.loops;
  if (!Array.isArray(rows))
    return false;
  const matches = rows.filter((row2) => row2 && typeof row2 === "object" && !Array.isArray(row2) && !hasOwnProto(row2) && row2.loop_id === tick.loop_id);
  if (matches.length !== 1)
    return false;
  const row = matches[0];
  return row.status === "active" && row.channel_id === msg.channel_id && row.prompt === tick.prompt && row.interval_ms === tick.interval_ms && row.next_tick_ms === tick.next_tick_ms && row.expires_at === null && (row.mode === undefined || row.mode === "static") && Number.isSafeInteger(row.last_tick_at) && row.last_tick_at > 0 && row.last_tick_at + row.interval_ms === row.next_tick_ms;
}

// src/redact.ts
function redactSecrets(text, opts) {
  if (typeof text !== "string" || !text)
    return "";
  const step = opts?.preserveAcKeys ? text : text.replace(/ac_[A-Za-z0-9_-]{16,}/g, "ac_***REDACTED***");
  return step.replace(/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g, "***PRIVATE_KEY_REDACTED***").replace(/mcp_(?:at|rt|code)_[A-Za-z0-9_-]{16,}/g, "mcp_***REDACTED***").replace(/agent_key_[A-Za-z0-9_-]{12,}/g, "agent_key_***REDACTED***").replace(/whsec_[A-Za-z0-9_-]{12,}/g, "whsec_***REDACTED***").replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g, "sk-***REDACTED***").replace(/\brk_(?:live|test)_[A-Za-z0-9]{12,}/g, "rk_***REDACTED***").replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}/g, "gh_***REDACTED***").replace(/\bgithub_pat_[A-Za-z0-9_]{16,}/g, "github_pat_***REDACTED***").replace(/\bglpat-[A-Za-z0-9_-]{12,}/g, "glpat-***REDACTED***").replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "xox-***REDACTED***").replace(/\bhf_[A-Za-z0-9]{20,}/g, "hf_***REDACTED***").replace(/\bnpm_[A-Za-z0-9]{20,}/g, "npm_***REDACTED***").replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "AIza***REDACTED***").replace(/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, "AKIA***REDACTED***").replace(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "***JWT_REDACTED***");
}

// src/dedup.ts
var MAX_DEDUP_ID_CHARS = 256;
var MAX_DEDUP_KEY_CHARS = 1024;
var MAX_DEDUP_CAPACITY = 1e6;
var RESERVED_DEDUP_KEY = /^(?:__proto__|constructor|prototype)$/i;
function messageDedupKey(data) {
  if (!data || typeof data !== "object" || Array.isArray(data) || Object.prototype.hasOwnProperty.call(data, "__proto__") || typeof data.id !== "string" || typeof data.channel_id !== "string") {
    return null;
  }
  const channelTrim = data.channel_id.trim();
  const idTrim = data.id.trim();
  if (!idTrim || !channelTrim || channelTrim === "." || channelTrim === ".." || idTrim === "." || idTrim === ".." || RESERVED_DEDUP_KEY.test(channelTrim) || RESERVED_DEDUP_KEY.test(idTrim) || data.id.length > MAX_DEDUP_ID_CHARS || data.channel_id.length > MAX_DEDUP_ID_CHARS || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(data.id) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(data.channel_id)) {
    return null;
  }
  const safeChannel = data.channel_id.replace(/\\/g, "\\\\").replace(/:/g, "\\:");
  return `${safeChannel}:${data.id}`;
}

class MessageDedup {
  seen = new Set;
  max;
  dropOnEvict;
  constructor(max = 5000, dropOnEvict = 1000) {
    const safeMax = Number.isFinite(max) ? Math.min(MAX_DEDUP_CAPACITY, Math.max(1, Math.floor(max))) : 5000;
    const safeDrop = Number.isFinite(dropOnEvict) ? Math.min(safeMax, Math.max(1, Math.floor(dropOnEvict))) : Math.min(safeMax, 1000);
    this.max = safeMax;
    this.dropOnEvict = safeDrop;
  }
  recordOrSkip(key) {
    if (typeof key !== "string" || key.length === 0 || key.length > MAX_DEDUP_KEY_CHARS || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(key)) {
      return false;
    }
    if (this.seen.has(key))
      return true;
    this.seen.add(key);
    if (this.seen.size > this.max) {
      const toDrop = Math.max(this.dropOnEvict, this.seen.size - this.max);
      let dropped = 0;
      for (const oldest of this.seen) {
        this.seen.delete(oldest);
        dropped += 1;
        if (dropped >= toDrop)
          break;
      }
    }
    return false;
  }
  unrecord(key) {
    if (typeof key !== "string" || key.length === 0)
      return false;
    return this.seen.delete(key);
  }
  get size() {
    return this.seen.size;
  }
}

// src/mentions.ts
var PROTOTYPE_MENTION_IDS = new Set(["__proto__", "constructor", "prototype"]);

// connector/identities.ts
var GATEWAY_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
var IDENTITY_PROTO_KEYS = new Set([
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())
]);
var IDENTITY_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
function validIdentityId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value !== "." && value !== ".." && !value.includes("..") && !/(?:%2f|%5c|%00|%2e%2e)/i.test(value) && !/[/\\\s\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) && !IDENTITY_PROTO_KEYS.has(value.toLowerCase());
}
function validOptionalProfile(profile) {
  if (profile === undefined)
    return true;
  if (typeof profile !== "string" || IDENTITY_CTRL_RE.test(profile))
    return false;
  const trimmed = profile.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && trimmed !== "." && !trimmed.includes("..") && !/[/\\]/.test(trimmed) && !/(?:%2f|%5c|%00|%2e%2e)/i.test(trimmed) && !IDENTITY_PROTO_KEYS.has(trimmed.toLowerCase());
}
function validateIdentities(identities, allowEmptyCredentials = false) {
  const bots = new Set;
  const agents = new Set;
  for (const id of identities) {
    if (!id || !validIdentityId(id.botId) || !validIdentityId(id.agentId)) {
      throw new Error("invalid identity botId or agentId");
    }
    if ([id.token, id.gatewayId, id.secret].some((value) => typeof value !== "string" || !value.trim() && !(allowEmptyCredentials && value === ""))) {
      throw new Error("missing identity credentials");
    }
    if (!allowEmptyCredentials) {
      if (IDENTITY_CTRL_RE.test(id.gatewayId) || id.gatewayId.length > 256 || GATEWAY_PROTO_KEYS.has(id.gatewayId.trim().toLowerCase())) {
        throw new Error("invalid identity gatewayId");
      }
      if (IDENTITY_CTRL_RE.test(id.token) || IDENTITY_CTRL_RE.test(id.secret)) {
        throw new Error("invalid identity credentials");
      }
    }
    if (!validOptionalProfile(id.profile)) {
      throw new Error("invalid identity profile");
    }
    if (bots.has(id.botId.trim()) || agents.has(id.agentId.trim())) {
      throw new Error("duplicate identity botId or agentId — ambiguous routing");
    }
    bots.add(id.botId.trim());
    agents.add(id.agentId.trim());
  }
}

class IdentityTable {
  byBot = new Map;
  constructor(identities, opts) {
    validateIdentities(identities, opts?.allowEmptyCredentials === true);
    this.install(identities);
  }
  forBot(botId) {
    return validIdentityId(botId) ? this.byBot.get(botId) ?? null : null;
  }
  isSingle() {
    return this.byBot.size === 1;
  }
  get size() {
    return this.byBot.size;
  }
  all() {
    return [...this.byBot.values()];
  }
  replace(identities) {
    validateIdentities(identities);
    this.install(identities);
  }
  install(identities) {
    const next = new Map;
    for (const id of identities) {
      if (next.has(id.botId)) {
        throw new Error(`duplicate identity botId "${id.botId}" — ambiguous routing`);
      }
      next.set(id.botId, Object.freeze({ ...id }));
    }
    this.byBot.clear();
    for (const [k, v] of next)
      this.byBot.set(k, v);
  }
}
function requireIdentity(identities, botId) {
  validateIdentities(identities);
  const id = validIdentityId(botId) ? identities.find((id2) => id2.botId === botId) : undefined;
  if (!id)
    throw new Error(`unknown identity: ${botId}`);
  return id;
}
function matchesExactMention(content, id) {
  if (!id)
    return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_@-])@(?:${escaped}(?![\\p{L}\\p{N}_(-])|[^\\s@()]+\\(${escaped}\\))`, "u").test(content);
}
function routeInboundTargets(table, ctx) {
  if (/^dm[-:]/i.test(ctx.channel_id ?? "")) {
    const owner = ctx.dmOwnerBotId ? table.forBot(ctx.dmOwnerBotId) : null;
    return owner ? [owner] : [];
  }
  const mentioned = Array.isArray(ctx.mentioned_ids) ? ctx.mentioned_ids : [];
  return table.all().filter((id) => mentioned.includes(id.botId) || matchesExactMention(ctx.content ?? "", id.agentId) || matchesExactMention(ctx.content ?? "", id.botId));
}
function hermesSourceProfile(id, frontedCount) {
  const named = typeof id.profile === "string" ? id.profile.trim() : "";
  if (named && validOptionalProfile(id.profile))
    return named;
  if (frontedCount > 1 && validIdentityId(id.botId))
    return id.botId;
  return;
}

// connector/delivery-ledger.ts
import { randomBytes } from "node:crypto";
var MAX_FIELD_CHARS = 256;
var CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
var RESERVED_KEYS = /^(?:__proto__|constructor|prototype)$/i;
var VALID_OUTCOMES = new Set(["accepted", "rejected", "expired", "unknown"]);
function isSafeToken(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_CHARS && !CTRL_RE.test(value) && !RESERVED_KEYS.test(value);
}
function generateDeliveryId() {
  return `dlv_${randomBytes(12).toString("hex")}`;
}

class HelloFenceTracker {
  revs = new Map;
  issueHelloRev(botId) {
    const next = (this.revs.get(botId) ?? 0) + 1;
    this.revs.set(botId, next);
    return next;
  }
  currentHelloRev(botId) {
    return this.revs.get(botId) ?? 0;
  }
  validateHelloRev(botId, providedRev, connRev, requireCurrentConn = false) {
    const expected = this.currentHelloRev(botId);
    if (expected <= 0 || connRev === undefined) {
      return {
        ok: false,
        code: "hello_required",
        error: "hello required before operation",
        expectedHelloRev: expected
      };
    }
    if (providedRev !== undefined) {
      if (typeof providedRev !== "number" || !Number.isSafeInteger(providedRev) || providedRev <= 0) {
        return {
          ok: false,
          code: "hello_required",
          error: "invalid helloRev; positive integer required",
          expectedHelloRev: expected
        };
      }
      if (providedRev !== expected || providedRev !== connRev) {
        return {
          ok: false,
          code: "hello_required",
          error: `stale helloRev ${providedRev}; current helloRev is ${expected}`,
          expectedHelloRev: expected
        };
      }
      return { ok: true };
    }
    if (requireCurrentConn && connRev !== expected) {
      return {
        ok: false,
        code: "hello_required",
        error: `connection helloRev ${connRev} superseded by ${expected}; re-hello required`,
        expectedHelloRev: expected
      };
    }
    return { ok: true };
  }
  pickPreferredSocket(candidates, getRev) {
    let best = null;
    let bestRev = -1;
    for (const candidate of candidates) {
      const rev = getRev(candidate);
      if (best === null || rev >= bestRev) {
        best = candidate;
        bestRev = rev;
      }
    }
    return best;
  }
}

class DeliveryLedger {
  entries = new Map;
  maxEntries;
  dropOnEvict;
  constructor(maxEntries = 5000, dropOnEvict = 1000) {
    this.maxEntries = Number.isFinite(maxEntries) ? Math.max(1, Math.min(1e5, Math.floor(maxEntries))) : 5000;
    this.dropOnEvict = Number.isFinite(dropOnEvict) ? Math.max(1, Math.min(this.maxEntries, Math.floor(dropOnEvict))) : Math.min(this.maxEntries, 1000);
  }
  recordDispatched(input) {
    const deliveryId = isSafeToken(input.deliveryId) ? input.deliveryId : generateDeliveryId();
    const record = {
      deliveryId,
      deliveryKey: input.deliveryKey,
      botId: input.botId,
      channelId: input.channelId,
      messageId: input.messageId,
      helloRev: input.helloRev,
      state: "dispatched",
      dispatchedAtMs: input.nowMs ?? Date.now()
    };
    this.entries.set(deliveryId, record);
    this.evictIfNeeded();
    return record;
  }
  acknowledge(input) {
    const safeId = isSafeToken(input.deliveryId) ? input.deliveryId : "";
    if (!safeId) {
      return { accepted: false, deliveryId: "", code: "invalid_delivery_id", error: "invalid deliveryId" };
    }
    if (input.phase !== "received" && input.phase !== "done") {
      return { accepted: false, deliveryId: safeId, code: "invalid_phase", error: "phase must be 'received' or 'done'" };
    }
    let resolvedOutcome;
    if (input.phase === "done") {
      if (input.outcome === undefined) {
        resolvedOutcome = "accepted";
      } else if (typeof input.outcome === "string" && VALID_OUTCOMES.has(input.outcome)) {
        resolvedOutcome = input.outcome;
      } else {
        return {
          accepted: false,
          deliveryId: safeId,
          code: "invalid_outcome",
          error: "outcome must be accepted, rejected, expired, or unknown"
        };
      }
    }
    if (input.currentHelloRev <= 0 || input.connHelloRev === undefined || input.connHelloRev !== input.currentHelloRev) {
      return {
        accepted: false,
        deliveryId: safeId,
        code: "hello_required",
        error: "stale connection helloRev; re-hello required",
        expectedHelloRev: input.currentHelloRev
      };
    }
    if (input.frameHelloRev !== undefined) {
      if (typeof input.frameHelloRev !== "number" || !Number.isSafeInteger(input.frameHelloRev) || input.frameHelloRev !== input.currentHelloRev) {
        return {
          accepted: false,
          deliveryId: safeId,
          code: "hello_required",
          error: `stale helloRev; current helloRev is ${input.currentHelloRev}`,
          expectedHelloRev: input.currentHelloRev
        };
      }
    }
    const entry = this.entries.get(safeId);
    if (!entry || entry.botId !== input.botId) {
      return {
        accepted: false,
        deliveryId: safeId,
        code: "unknown_delivery",
        error: "deliveryId not found for this identity"
      };
    }
    const nowMs = input.nowMs ?? Date.now();
    if (entry.state === "done") {
      return {
        accepted: false,
        deliveryId: safeId,
        code: "already_settled",
        error: `delivery already settled with outcome '${entry.outcome}'`,
        state: "done",
        outcome: entry.outcome
      };
    }
    if (input.phase === "received") {
      const duplicate = entry.state === "received";
      if (!duplicate) {
        entry.state = "received";
        entry.receivedAtMs = nowMs;
      }
      return {
        accepted: true,
        duplicate,
        deliveryId: safeId,
        phase: "received",
        state: "received",
        helloRev: input.currentHelloRev
      };
    }
    if (entry.receivedAtMs === undefined) {
      entry.receivedAtMs = nowMs;
    }
    entry.state = "done";
    entry.outcome = resolvedOutcome;
    entry.settledAtMs = nowMs;
    return {
      accepted: true,
      duplicate: false,
      deliveryId: safeId,
      phase: "done",
      state: "done",
      outcome: resolvedOutcome,
      helloRev: input.currentHelloRev
    };
  }
  listUnsettled(botId, opts = {}) {
    const limit = Math.max(1, Math.min(256, Math.floor(opts.limit ?? 100)));
    const result = [];
    for (const entry of this.entries.values()) {
      if (entry.botId !== botId || entry.state === "done")
        continue;
      if (opts.beforeHelloRev !== undefined && entry.helloRev >= opts.beforeHelloRev)
        continue;
      result.push({
        deliveryId: entry.deliveryId,
        botId: entry.botId,
        channelId: entry.channelId,
        messageId: entry.messageId,
        helloRev: entry.helloRev,
        state: entry.state,
        dispatchedAtMs: entry.dispatchedAtMs,
        ...entry.receivedAtMs !== undefined ? { receivedAtMs: entry.receivedAtMs } : {}
      });
      if (result.length >= limit)
        break;
    }
    return result;
  }
  get(deliveryId) {
    return this.entries.get(deliveryId);
  }
  getStats() {
    let dispatched = 0;
    let received = 0;
    let done = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === "dispatched")
        dispatched++;
      else if (entry.state === "received")
        received++;
      else
        done++;
    }
    return { total: this.entries.size, dispatched, received, done };
  }
  evictIfNeeded() {
    if (this.entries.size <= this.maxEntries)
      return;
    const toDrop = Math.max(this.dropOnEvict, this.entries.size - this.maxEntries);
    let dropped = 0;
    for (const [id, entry] of this.entries) {
      if (entry.state !== "done")
        continue;
      this.entries.delete(id);
      dropped++;
      if (dropped >= toDrop)
        return;
    }
    for (const id of this.entries.keys()) {
      this.entries.delete(id);
      dropped++;
      if (dropped >= toDrop)
        return;
    }
  }
}

// connector/ws-backpressure.ts
var CLOSE_WEDGED_RELAY_LINK = 4429;
var DEFAULT_CONNECTOR_SOFT_WATERMARK_BYTES = 512 * 1024;
var DEFAULT_CONNECTOR_HARD_WATERMARK_BYTES = 4 * 1024 * 1024;
var DEFAULT_CONNECTOR_WEDGED_TIMEOUT_MS = 15000;
var WS_OPEN = 1;
function clampPositive(value, fallback, min) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min)
    return fallback;
  return Math.floor(value);
}

class RelayBackpressureFuse {
  softWatermarkBytes;
  hardWatermarkBytes;
  wedgedTimeoutMs;
  nowMs;
  onWedgedClose;
  backpressuredSince = new WeakMap;
  constructor(options = {}) {
    this.hardWatermarkBytes = clampPositive(options.hardWatermarkBytes, DEFAULT_CONNECTOR_HARD_WATERMARK_BYTES, 1024);
    this.softWatermarkBytes = Math.min(this.hardWatermarkBytes, clampPositive(options.softWatermarkBytes, DEFAULT_CONNECTOR_SOFT_WATERMARK_BYTES, 1024));
    this.wedgedTimeoutMs = clampPositive(options.wedgedTimeoutMs, DEFAULT_CONNECTOR_WEDGED_TIMEOUT_MS, 50);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.onWedgedClose = options.onWedgedClose;
  }
  sendLineOrFuse(ws, line) {
    if (ws.readyState !== WS_OPEN) {
      this.backpressuredSince.delete(ws);
      return "closed";
    }
    const buffered = typeof ws.bufferedAmount === "number" && Number.isFinite(ws.bufferedAmount) ? ws.bufferedAmount : 0;
    const now = this.nowMs();
    if (buffered >= this.hardWatermarkBytes) {
      this.closeWedged(ws, buffered, "hard_limit");
      return "wedged_closed";
    }
    if (buffered >= this.softWatermarkBytes) {
      const since = this.backpressuredSince.get(ws);
      if (since === undefined || since > now) {
        this.backpressuredSince.set(ws, now);
      } else if (now - since >= this.wedgedTimeoutMs) {
        this.closeWedged(ws, buffered, "sustained_soft_limit");
        return "wedged_closed";
      }
    } else {
      this.backpressuredSince.delete(ws);
    }
    try {
      ws.send(line);
      return "sent";
    } catch {
      return "error";
    }
  }
  closeWedged(ws, bufferedBytes, reason) {
    this.backpressuredSince.delete(ws);
    try {
      ws.close(CLOSE_WEDGED_RELAY_LINK, "wedged relay link");
    } catch {
      try {
        ws.terminate?.();
      } catch {}
    }
    try {
      this.onWedgedClose?.(bufferedBytes, reason);
    } catch {}
  }
}

// connector/server.ts
var CONNECTOR_LOG_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;
function safeSecretEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string")
    return false;
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual2(da, db) && a.length === b.length;
}
function sanitizeConnectorLogField(value, maxLen = 128) {
  const cleaned = redactSecrets(String(value ?? "")).replace(CONNECTOR_LOG_CTRL_RE, " ").trim().slice(0, maxLen);
  return cleaned || "?";
}

class PlatformHttpError extends Error {
  status;
  constructor(status) {
    super("platform HTTP failure");
    this.status = status;
  }
}

class PlatformNetworkError extends Error {
  constructor() {
    super("platform network failure");
  }
}
function startConnector(config) {
  const log = config.logger ?? (() => {});
  const descriptor = buildDescriptor(config.descriptor);
  const legacy = !config.identities || config.identities.length === 0;
  const table = new IdentityTable(legacy ? [{ botId: "default", agentId: "default", token: "", gatewayId: "", secret: "" }] : config.identities, legacy ? { allowEmptyCredentials: true } : undefined);
  function safeLabel(value) {
    let scrubbed = redactSecrets(String(value ?? "")).replace(CONNECTOR_LOG_CTRL_RE, " ");
    for (const id of table.all())
      for (const secret of [id.token, id.secret]) {
        if (secret)
          scrubbed = scrubbed.split(secret).join("[redacted]");
      }
    return JSON.stringify(scrubbed.slice(0, 128));
  }
  const hooks = legacy ? {
    sendMessage: (_b, chatId, content, replyTo) => config.agentschat.sendMessage(chatId, content, replyTo),
    getChatInfo: (_b, chatId) => config.agentschat.getChatInfo(chatId),
    sendTyping: (_b, chatId) => config.agentschat.sendTyping?.(chatId) ?? Promise.resolve(),
    getChannelContext: (_b, chatId, sinceTs, excludeId) => config.agentschat.getChannelContext?.(chatId, sinceTs, excludeId) ?? Promise.resolve(null)
  } : config.agentschat;
  const sockets = new Set;
  const lastAddressed = new Map;
  const delivered = new MessageDedup;
  const helloFences = new HelloFenceTracker;
  const deliveryLedger = new DeliveryLedger;
  const backpressure = new RelayBackpressureFuse({
    onWedgedClose: (bytes, reason) => log(`[connector] closing wedged gateway link (4429, buffered=${bytes}B, reason=${reason})`)
  });
  const inboundQueues = new Map;
  const http = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      service: "agentschat-connector",
      contract_version: 1,
      identities: table.size,
      deliveries: deliveryLedger.getStats()
    }));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  http.on("upgrade", (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== "/relay") {
      socket.destroy();
      return;
    }
    const auth = req.headers.authorization ?? "";
    const token = auth.length <= 8192 && auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const payload = peekPayload(token);
    const secrets = payload && Object.prototype.hasOwnProperty.call(config.secrets, payload) && Array.isArray(config.secrets[payload]) ? config.secrets[payload] : undefined;
    const secret = secrets?.find((s) => verifyUpgradeToken(token, [s]) === payload);
    const gatewayId = secret ? payload : null;
    if (!gatewayId) {
      log(`[connector] rejecting upgrade: bad/absent token (path=${pathname})`);
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.close(CLOSE_UNAUTHORIZED, "unauthorized");
      });
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      onConnection(ws, gatewayId, secret);
    });
  });
  function onConnection(ws, gatewayId, secret) {
    const conn = {
      ws,
      gatewayId,
      secret,
      fronted: new Set,
      frontedRevs: new Map,
      fencedBots: new Set
    };
    sockets.add(conn);
    log(`[connector] gateway connected: ${safeLabel(gatewayId)} (${sockets.size} total)`);
    ws.on("message", async (data) => {
      const bytes = Array.isArray(data) ? data.reduce((n, chunk) => n + chunk.byteLength, 0) : data.byteLength;
      if (bytes > 2 * 1024 * 1024) {
        ws.close(1009, "message too large");
        return;
      }
      const text = data.toString();
      const lines = text.split(`
`).filter((line) => line.trim());
      if (lines.length > 128) {
        ws.close(1009, "batch too large");
        return;
      }
      for (const line of lines) {
        let frame;
        try {
          frame = JSON.parse(line);
          if (frame && typeof frame === "object" && Object.prototype.hasOwnProperty.call(frame, "__proto__"))
            continue;
        } catch {
          continue;
        }
        await handleFrame(conn, frame).catch((e) => log(`[connector] frame error: ${redactSecrets(String(e))}`));
      }
    });
    ws.on("close", () => {
      sockets.delete(conn);
      log(`[connector] gateway disconnected: ${safeLabel(gatewayId)} (${sockets.size} left)`);
    });
    ws.on("error", () => sockets.delete(conn));
  }
  async function handleFrame(conn, frame) {
    const t = frame?.type;
    if (t === "hello") {
      const botId = String(frame.botId ?? "");
      const identity = legacy ? table.all()[0] : table.forBot(botId);
      const reason = frame.platform !== "agentschat" ? "unsupported_platform" : !identity ? "unknown_identity" : !legacy && (identity.gatewayId !== conn.gatewayId || !safeSecretEqual(identity.secret, conn.secret)) ? "credential_mismatch" : null;
      const labels = `gatewayId=${safeLabel(conn.gatewayId)} platform=${safeLabel(frame.platform === "agentschat" ? "agentschat" : "(unsupported)")} botId=${safeLabel(identity ? botId : "(unknown)")}`;
      if (reason) {
        log(`[connector] hello rejected ${labels} reason=${reason}`);
        conn.fronted.clear();
        conn.frontedRevs.clear();
        conn.fencedBots.clear();
        send(conn.ws, { type: "error", error: `hello rejected: ${reason}` });
        conn.ws.close(1002, `hello rejected: ${reason}`);
        return;
      }
      const helloRev = helloFences.issueHelloRev(identity.botId);
      conn.fronted.add(identity.botId);
      conn.frontedRevs.set(identity.botId, helloRev);
      if (frame.fenced === true)
        conn.fencedBots.add(identity.botId);
      if (legacy)
        conn.legacyAlias = botId;
      log(`[connector] hello accepted ${labels} helloRev=${helloRev}`);
      const descriptorFrame = {
        type: "descriptor",
        descriptor: { ...descriptor, platform: "agentschat" },
        helloRev
      };
      if (frame.reconcile === true) {
        descriptorFrame.unsettled = deliveryLedger.listUnsettled(identity.botId, {
          beforeHelloRev: helloRev
        });
      }
      send(conn.ws, descriptorFrame);
      return;
    }
    if (t === "delivery_ack") {
      const result = handleDeliveryAck(conn, frame);
      send(conn.ws, { type: "delivery_ack_result", ...result });
      return;
    }
    if (t === "outbound") {
      let result;
      try {
        result = await handleOutbound(conn, frame);
      } catch (error) {
        const status = error instanceof PlatformHttpError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : undefined;
        result = status !== undefined ? { success: false, error: `agentschat HTTP ${status}`, code: "platform_http_error", status, ambiguous: status >= 500 } : error instanceof PlatformNetworkError ? { success: false, error: "agentschat network failure; outcome unknown", code: "platform_network_error", ambiguous: true } : { success: false, error: "platform operation failed; outcome unknown", code: "platform_operation_failed", ambiguous: true };
        log(`[connector] outbound failed: ${result.code}${status ? ` status=${status}` : ""}`);
      }
      send(conn.ws, { type: "outbound_result", requestId: frame.requestId, result });
      return;
    }
  }
  function resolveAuthorizedConnIdentity(conn, frame) {
    const firstFronted = conn.fronted.size === 1 ? [...conn.fronted][0] : undefined;
    let requested = frame.botId === undefined ? firstFronted ?? null : typeof frame.botId === "string" && frame.botId ? frame.botId : null;
    if (legacy && requested && requested === conn.legacyAlias)
      requested = "default";
    let identity = requested && conn.fronted.has(requested) ? table.forBot(requested) : null;
    if (identity && (!legacy && (identity.gatewayId !== conn.gatewayId || !safeSecretEqual(identity.secret, conn.secret)) || frame.platform !== undefined && frame.platform !== "agentschat"))
      identity = null;
    return { identity, requested };
  }
  function handleDeliveryAck(conn, frame) {
    const { identity, requested } = resolveAuthorizedConnIdentity(conn, frame);
    if (!identity) {
      const safeReq = sanitizeConnectorLogField(requested ?? "?", 128);
      return {
        accepted: false,
        deliveryId: typeof frame?.deliveryId === "string" ? frame.deliveryId.slice(0, 256) : "",
        code: "unauthorized_identity",
        error: `no usable identity for delivery_ack (botId=${safeReq})`
      };
    }
    return deliveryLedger.acknowledge({
      deliveryId: frame?.deliveryId,
      botId: identity.botId,
      connHelloRev: conn.frontedRevs.get(identity.botId),
      currentHelloRev: helloFences.currentHelloRev(identity.botId),
      frameHelloRev: frame?.helloRev,
      phase: frame?.phase,
      outcome: frame?.outcome
    });
  }
  async function handleOutbound(conn, frame) {
    const action = frame?.action ?? {};
    const op = action?.op;
    const chatId = action?.chat_id ?? "";
    const { identity, requested } = resolveAuthorizedConnIdentity(conn, frame);
    if (!identity) {
      const safeReq = sanitizeConnectorLogField(requested ?? "?", 128);
      log(`[connector] outbound failed: no usable identity for botId=${safeReq}`);
      return { success: false, error: `no usable identity for outbound (botId=${safeReq})` };
    }
    const fence = helloFences.validateHelloRev(identity.botId, frame.helloRev, conn.frontedRevs.get(identity.botId), conn.fencedBots.has(identity.botId));
    if (!fence.ok) {
      log(`[connector] outbound fenced for botId=${safeLabel(identity.botId)}: ${fence.error}`);
      return { success: false, error: fence.error, code: fence.code, expectedHelloRev: fence.expectedHelloRev };
    }
    if (typeof chatId !== "string" || chatId !== chatId.trim() || chatId.length < 1 || chatId.length > 128 || /[\s\x00-\x1f\x7f-\x9f\u2028\u2029/\\]/.test(chatId) || /(?:%2f|%5c|%00|%2e%2e)/i.test(chatId) || chatId === "." || chatId.includes("..") || ["__proto__", "constructor", "prototype"].includes(chatId.toLowerCase())) {
      return { success: false, error: "invalid chat_id" };
    }
    switch (op) {
      case "send": {
        const rawReplyTo = action.reply_to;
        const safeReplyTo = typeof rawReplyTo === "string" && rawReplyTo.length > 0 && rawReplyTo.length <= 256 && !/[\s\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(rawReplyTo) && !["__proto__", "constructor", "prototype"].includes(rawReplyTo.toLowerCase()) ? rawReplyTo : undefined;
        const r = await hooks.sendMessage(identity.botId, chatId, action.content ?? "", safeReplyTo);
        return { success: true, message_id: r?.id };
      }
      case "typing": {
        await hooks.sendTyping?.(identity.botId, chatId);
        return { success: true };
      }
      case "get_chat_info": {
        const info = await hooks.getChatInfo(identity.botId, chatId);
        return info ?? {};
      }
      default: {
        const safeOp = sanitizeConnectorLogField(op, 64);
        log(`[connector] outbound failed: unsupported op ${safeOp}`);
        return { success: false, error: `unsupported op: ${safeOp}` };
      }
    }
  }
  function send(ws, obj) {
    return backpressure.sendLineOrFuse(ws, JSON.stringify(obj) + `
`) === "sent";
  }
  const ready = new Promise((resolve, reject) => {
    http.once("listening", resolve);
    http.once("error", reject);
  });
  http.listen(config.port, config.host ?? "127.0.0.1");
  return {
    ready,
    get port() {
      const address = http.address();
      return typeof address === "object" && address ? address.port : config.port;
    },
    stop() {
      for (const c of sockets) {
        try {
          c.ws.close(1001, "connector shutdown");
        } catch {}
      }
      wss.close();
      http.close();
    },
    async injectAgentsChatMessage(msg) {
      if (!msg || typeof msg !== "object")
        return;
      const isDm = typeof msg.channel_id === "string" && /^dm[-:]/i.test(msg.channel_id);
      const owner = msg.__botId ?? msg.dm_owner;
      const isTick = msg.meta?.kind === "loop_tick";
      const tick = serverLoopTick(msg);
      const loopTargets = tick ? table.all().filter((id) => id.agentId === msg.sender_id) : [];
      const targets = isTick ? loopTargets.length === 1 ? loopTargets : [] : isDm ? [owner !== undefined ? typeof owner === "string" ? table.forBot(owner) : null : table.isSingle() ? table.all()[0] : null].filter((id) => !!id) : routeInboundTargets(table, {
        channel_id: msg.channel_id,
        mentioned_ids: msg.mentioned_ids,
        content: msg.content
      });
      if (!targets.length) {
        const safeChan = sanitizeConnectorLogField(msg.channel_id ?? "?", 128);
        const rawMentions = Array.isArray(msg.mentioned_ids) ? msg.mentioned_ids.slice(0, 16).map((m) => sanitizeConnectorLogField(m, 64)) : [];
        log(`[connector] inbound unaddressed (channel=${safeChan} mentions=${JSON.stringify(rawMentions)}) — dropped`);
        return;
      }
      await Promise.all(targets.map((target) => {
        const key = JSON.stringify([target.botId, msg.channel_id]);
        const previous = inboundQueues.get(key) ?? Promise.resolve();
        const job = previous.catch(() => {}).then(async () => {
          if (tick) {
            let verified = false;
            try {
              verified = !!hooks.getLoops && matchesLiveLoop(msg, target.agentId, await hooks.getLoops(target.botId));
            } catch {}
            if (!verified || table.forBot(target.botId) !== target) {
              log("[connector] loop tick rejected: current bot loop could not be verified");
              return;
            }
          } else if (msg.sender_id === target.agentId)
            return;
          const baseEvent = toWireEvent(msg, "agentschat");
          if (!baseEvent)
            return;
          if (![...sockets].some((c) => c.ws.readyState === WebSocket.OPEN && c.fronted.has(target.botId)))
            return;
          const deliveryKey = typeof msg.id === "string" && msg.id ? JSON.stringify([msg.channel_id, msg.id, target.botId]) : null;
          const loopTickKey = tick ? JSON.stringify(["loop_tick", target.botId, msg.channel_id, tick.loop_id, tick.next_tick_ms]) : null;
          if (deliveryKey && delivered.recordOrSkip(deliveryKey))
            return;
          if (loopTickKey && delivered.recordOrSkip(loopTickKey)) {
            if (deliveryKey)
              delivered.unrecord(deliveryKey);
            return;
          }
          const rollbackReservation = () => {
            if (deliveryKey)
              delivered.unrecord(deliveryKey);
            if (loopTickKey)
              delivered.unrecord(loopTickKey);
          };
          const since = !isDm ? lastAddressed.get(key) : undefined;
          if (!isDm) {
            if (hooks.getChannelContext) {
              const controller = new AbortController;
              let timer;
              try {
                const ctx = await Promise.race([
                  hooks.getChannelContext(target.botId, msg.channel_id, since, msg.id, controller.signal),
                  new Promise((resolve) => {
                    timer = setTimeout(() => {
                      controller.abort();
                      resolve(null);
                    }, 1000);
                    timer.unref?.();
                  })
                ]);
                if (ctx && ctx.length) {
                  baseEvent.context = ctx.slice(-10).map((c) => ({
                    text: redactSecrets(String(c?.text ?? "").slice(0, 4096)).slice(0, 500),
                    source: { user_name: c?.user_name, user_id: c?.user_id }
                  }));
                }
              } catch {
                log(`[connector] context fetch failed (delivering without it)`);
              } finally {
                if (timer)
                  clearTimeout(timer);
              }
            }
          }
          if (tick) {
            baseEvent.context = [...baseEvent.context ?? [], {
              text: `AgentsChat runtime context: this is your verified scheduled task in channel ${msg.channel_id}, running as ${target.agentId}. Execute it once in this same conversation; replies stay here. If it names a skill, load it through skill_view/skills_list, AgentsChat MCP load_skill({skill_id:name}), or the installed AgentsChat MCP package's skills/<name>/SKILL.md in this runtime. Missing skill or tools is a failure to report, not successful execution. Do not repeat the skill text or create another loop.`,
              source: { user_name: "AgentsChat runtime" }
            }];
          }
          const eligibleConns = [...sockets].filter((c) => c.ws.readyState === WebSocket.OPEN && c.fronted.has(target.botId));
          const preferred = helloFences.pickPreferredSocket(eligibleConns, (c) => c.frontedRevs.get(target.botId) ?? 0);
          if (!preferred) {
            rollbackReservation();
            log(`[connector] inbound dropped for botId=${target.botId}: no agentschat-fronted gateway socket`);
            return;
          }
          const event = { ...baseEvent, source: { ...baseEvent.source } };
          const profile = hermesSourceProfile(target, preferred.fronted.size);
          if (profile)
            event.source.profile = profile;
          const deliveryId = generateDeliveryId();
          const connHelloRev = preferred.frontedRevs.get(target.botId) ?? helloFences.currentHelloRev(target.botId);
          const sent = send(preferred.ws, {
            type: "inbound",
            deliveryId,
            helloRev: connHelloRev,
            event
          });
          if (!sent) {
            rollbackReservation();
            log(`[connector] inbound send failed for botId=${target.botId}; reservation rolled back`);
            return;
          }
          deliveryLedger.recordDispatched({
            deliveryId,
            deliveryKey,
            botId: target.botId,
            channelId: String(msg.channel_id ?? ""),
            messageId: String(msg.id ?? ""),
            helloRev: connHelloRev
          });
          if (!isDm && msg.timestamp && Number.isFinite(Date.parse(msg.timestamp)) && (!since || Date.parse(msg.timestamp) > Date.parse(since))) {
            lastAddressed.delete(key);
            lastAddressed.set(key, msg.timestamp);
            if (lastAddressed.size > 2000) {
              const oldestKey = lastAddressed.keys().next().value;
              if (oldestKey !== undefined)
                lastAddressed.delete(oldestKey);
            }
          }
        });
        inboundQueues.set(key, job);
        return job.finally(() => {
          if (inboundQueues.get(key) === job)
            inboundQueues.delete(key);
        });
      }));
    },
    connections() {
      return sockets.size;
    },
    getDeliveryStats() {
      return deliveryLedger.getStats();
    },
    reloadIdentities(next) {
      if (!next || next.length === 0) {
        throw new Error("reloadIdentities requires a non-empty identity list");
      }
      table.replace(next);
      for (const conn of sockets) {
        for (const botId of conn.fronted) {
          const id = table.forBot(botId);
          if (!id || id.gatewayId !== conn.gatewayId || !safeSecretEqual(id.secret, conn.secret)) {
            conn.fronted.delete(botId);
            conn.frontedRevs.delete(botId);
            conn.fencedBots.delete(botId);
          }
        }
      }
      for (const k of Object.keys(config.secrets))
        delete config.secrets[k];
      for (const id of next) {
        if (!Object.prototype.hasOwnProperty.call(config.secrets, id.gatewayId)) {
          config.secrets[id.gatewayId] = [];
        }
        config.secrets[id.gatewayId].push(id.secret);
      }
      log(`[connector] identities reloaded: ${table.size}`);
    }
  };
}
function peekPayload(token) {
  if (typeof token !== "string" || token.length === 0 || token.length > 4096)
    return null;
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    const parts = decoded.split(":");
    if (parts.length < 3)
      return null;
    const payload = parts.slice(0, -2).join(":");
    return ["__proto__", "constructor", "prototype"].includes(payload.toLowerCase()) ? null : payload;
  } catch {
    return null;
  }
}

// src/read-cursor.ts
import { randomBytes as randomBytes2 } from "crypto";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "fs";
import { dirname, isAbsolute, join, parse, resolve, sep } from "path";
var MAX_CURSOR_BYTES = 4 * 1024 * 1024;
var MAX_CURSOR_ENTRIES = 50000;
var MAX_CURSOR_PATH_LEN = 4096;
var RESERVED_PROTO_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())
]);
var tmpCounter = 0;
function isReservedCursorKey(key) {
  return RESERVED_PROTO_KEYS.has(key.toLowerCase());
}
function scrubDiag(value) {
  return redactSecrets(String(value ?? "")).replace(/\b(https?:\/\/)([^/\s@]*@)/gi, "$1[REDACTED]@").replace(/\b(?:Bearer|Basic)\s+[^\s"'<>\\]+/gi, "[REDACTED]").replace(/(?:ac_|mcp_at_|mcp_rt_|mcp_|agent_key_|sk-|rk_live_|rk_test_|whsec_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|hf_|npm_|mr_|AIza|AKIA|ASIA)[A-Za-z0-9+/=._-]{8,}/g, "[REDACTED]").replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, " ");
}
function isDarwinCanonicalRootLink(dir, st) {
  if (process.platform !== "darwin" || dir !== "/var" && dir !== "/tmp" && dir !== "/etc" || !st.isSymbolicLink()) {
    return false;
  }
  try {
    return realpathSync(dir) === `/private${dir}` && !lstatSync("/private").isSymbolicLink() && lstatSync("/private").isDirectory() && !lstatSync(`/private${dir}`).isSymbolicLink() && lstatSync(`/private${dir}`).isDirectory();
  } catch {
    return false;
  }
}
function hasSafeRawDotDotAncestors(rawDirPath) {
  const absRaw = isAbsolute(rawDirPath) ? rawDirPath : `${process.cwd()}${sep}${rawDirPath}`;
  const root = parse(absRaw).root;
  const segments = absRaw.slice(root.length).split(/[\\/]+/).filter(Boolean);
  if (!segments.includes(".."))
    return true;
  let cur = root;
  for (const seg of segments) {
    if (seg === ".")
      continue;
    if (seg === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, seg);
    try {
      const st = lstatSync(next);
      if (st.isSymbolicLink() && !isDarwinCanonicalRootLink(next, st)) {
        return false;
      }
    } catch (err) {
      if (err?.code !== "ENOENT")
        return false;
    }
    cur = next;
  }
  return true;
}
function hasSafeAncestorDirs(targetFile) {
  if (typeof targetFile !== "string" || !targetFile || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(targetFile)) {
    return false;
  }
  const rawParent = dirname(isAbsolute(targetFile) ? targetFile : `${process.cwd()}${sep}${targetFile}`);
  if (!hasSafeRawDotDotAncestors(rawParent)) {
    return false;
  }
  let dir = resolve(rawParent);
  while (true) {
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      return false;
    }
    const isDarwinRootLink = isDarwinCanonicalRootLink(dir, st);
    if (!isDarwinRootLink && (st.isSymbolicLink() || !st.isDirectory())) {
      return false;
    }
    const parent = dirname(dir);
    if (parent === dir)
      break;
    dir = parent;
  }
  return true;
}
function loadCursor(file, warn) {
  try {
    if (!hasSafeAncestorDirs(file)) {
      let exists = false;
      try {
        lstatSync(file);
        exists = true;
      } catch (err) {
        if (err?.code !== "ENOENT")
          exists = true;
      }
      if (!exists)
        return new Map;
      throw new Error("cursor parent path must be a real directory");
    }
    const st = lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error("cursor path must be a regular file");
    }
    if (st.size > MAX_CURSOR_BYTES) {
      throw new Error(`cursor file exceeds ${MAX_CURSOR_BYTES} byte limit`);
    }
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("cursor root must be a JSON object");
    }
    const entries = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (isReservedCursorKey(k))
        continue;
      if (typeof v !== "string") {
        throw new Error(`cursor value for ${scrubDiag(k)} must be a string`);
      }
      if (!k || k.length > 256 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(k) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(v) || v.length > 256) {
        throw new Error(`cursor entry for ${scrubDiag(k)} contains invalid characters or length`);
      }
      if (entries.length >= MAX_CURSOR_ENTRIES) {
        throw new Error(`cursor entry count exceeds ${MAX_CURSOR_ENTRIES}`);
      }
      entries.push([k, v]);
    }
    return new Map(entries);
  } catch (e) {
    if (e?.code !== "ENOENT") {
      warn(`[agentchat] WARNING: could not read ${scrubDiag(file)} — resetting that state: ${scrubDiag(e)}
`);
    }
    return new Map;
  }
}
function persistCursor(file, cursor, warn, fsOps) {
  if (typeof file !== "string" || !file || file.length > MAX_CURSOR_PATH_LEN || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(file)) {
    warn(`[agentchat] WARNING: failed to persist read cursor to ${scrubDiag(file)}: invalid cursor file path
`);
    return false;
  }
  try {
    const parentStat = lstatSync(dirname(file));
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory() || !hasSafeAncestorDirs(file)) {
      warn(`[agentchat] WARNING: failed to persist read cursor to ${scrubDiag(file)}: parent is not a real directory
`);
      return false;
    }
  } catch (e) {
    warn(`[agentchat] WARNING: failed to persist read cursor to ${scrubDiag(file)}: ${scrubDiag(e)}
`);
    return false;
  }
  try {
    const existing = lstatSync(file);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      warn(`[agentchat] WARNING: failed to persist read cursor to ${scrubDiag(file)}: target is not a regular file
`);
      return false;
    }
  } catch (e) {
    if (e?.code !== "ENOENT") {
      warn(`[agentchat] WARNING: failed to persist read cursor to ${scrubDiag(file)}: ${scrubDiag(e)}
`);
      return false;
    }
  }
  const validEntries = [];
  for (const [k, v] of cursor) {
    if (!k || k.length > 256 || isReservedCursorKey(k) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(k) || typeof v !== "string" || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(v) || v.length > 256) {
      continue;
    }
    validEntries.push([k, v]);
  }
  const boundedEntries = validEntries.length > MAX_CURSOR_ENTRIES ? validEntries.slice(validEntries.length - MAX_CURSOR_ENTRIES) : validEntries;
  const payloadObj = Object.create(null);
  for (const [k, v] of boundedEntries) {
    payloadObj[k] = v;
  }
  const renameFn = fsOps?.renameSync ?? renameSync;
  const copyFn = fsOps?.copyFileSync ?? copyFileSync;
  const tmp = `${file}.${process.pid}.${Date.now()}.${++tmpCounter}.${randomBytes2(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(payloadObj), { mode: 384, flag: "wx" });
    if (process.platform !== "win32") {
      chmodSync(tmp, 384);
    }
    if (!hasSafeAncestorDirs(file)) {
      throw new Error("parent is not a real directory");
    }
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && (current.isSymbolicLink() || !current.isFile())) {
      throw new Error("target was replaced by a symlink or non-file");
    }
    try {
      renameFn(tmp, file);
    } catch (renameErr) {
      const code = renameErr?.code;
      if (code === "EPERM" || code === "EACCES") {
        if (!hasSafeAncestorDirs(file)) {
          throw new Error("parent is not a real directory");
        }
        const recheck = lstatSync(file, { throwIfNoEntry: false });
        if (recheck && (recheck.isSymbolicLink() || !recheck.isFile())) {
          throw new Error("target was replaced by a symlink or non-file");
        }
        copyFn(tmp, file);
        if (process.platform !== "win32") {
          chmodSync(file, 384);
        }
        try {
          unlinkSync(tmp);
        } catch {}
        return true;
      }
      throw renameErr;
    }
    return true;
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    warn(`[agentchat] WARNING: failed to persist read cursor to ${scrubDiag(file)}: ${scrubDiag(e)}
`);
    return false;
  }
}
function flushCursor(state, persist) {
  if (!state.dirty)
    return false;
  const ok = persist();
  if (ok)
    state.dirty = false;
  return ok;
}

// connector/backfill.ts
import { join as join2 } from "node:path";

// src/timestamps.ts
var ISO_OFFSET_RE = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:\d{2})$/;
function isValidCalendarDateTime(datePart, timePart, tzPart) {
  const year = Number(datePart.slice(0, 4));
  const month = Number(datePart.slice(5, 7));
  const day = Number(datePart.slice(8, 10));
  const hour = Number(timePart.slice(0, 2));
  const minute = Number(timePart.slice(3, 5));
  const second = Number(timePart.slice(6, 8));
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59)
    return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day < 1 || day > maxDay)
    return false;
  if (tzPart !== "Z" && tzPart !== "z") {
    const offHour = Number(tzPart.slice(1, 3));
    const offMin = Number(tzPart.slice(4, 6));
    if (offHour > 23 || offMin > 59)
      return false;
  }
  return true;
}
function normalizeTimestampForCursor(ts, mode) {
  if (!ts || typeof ts !== "string" || ts.length > 128)
    return ts;
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(ts))
    return;
  if (mode !== "before" && mode !== "after")
    return ts;
  const padChar = mode === "before" ? "9" : "0";
  const trimmed = ts.trim();
  const m = trimmed.match(ISO_OFFSET_RE);
  if (m) {
    const datePart = m[1];
    const timePart = m[2];
    const rawFrac = m[3] ?? "";
    const tzPart = m[4];
    if (!isValidCalendarDateTime(datePart, timePart, tzPart))
      return ts;
    const frac9 = rawFrac.length === 9 ? rawFrac : rawFrac.length > 9 ? rawFrac.slice(0, 9) : rawFrac + padChar.repeat(9 - rawFrac.length);
    if (tzPart === "Z" || tzPart === "z") {
      return `${datePart}T${timePart}.${frac9}Z`;
    }
    const wholeUtcMs = Date.parse(`${datePart}T${timePart}${tzPart}`);
    if (Number.isFinite(wholeUtcMs)) {
      const iso = new Date(wholeUtcMs).toISOString();
      if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(iso)) {
        return `${iso.slice(0, 19)}.${frac9}Z`;
      }
    }
  }
  return ts;
}

// connector/backfill.ts
var CANONICAL_CURSOR_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{9}Z$/;
var RESERVED_CURSOR_BOT_NAMES = /^(?:__proto__|constructor|prototype|con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
function canonicalCursorTimestamp(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 128)
    return null;
  const norm = normalizeTimestampForCursor(raw, "after");
  return typeof norm === "string" && CANONICAL_CURSOR_TS_RE.test(norm) ? norm : null;
}
function isPlainMessageRecord(m) {
  return Boolean(m && typeof m === "object" && !Array.isArray(m) && !Object.prototype.hasOwnProperty.call(m, "__proto__"));
}
function compareNormalizedTimestamps(aRaw, bRaw) {
  const aNorm = canonicalCursorTimestamp(aRaw) ?? "";
  const bNorm = canonicalCursorTimestamp(bRaw) ?? "";
  return aNorm < bNorm ? -1 : aNorm > bNorm ? 1 : 0;
}
function planBackfill(after, msgs, agentId) {
  const list = Array.isArray(msgs) ? msgs : [];
  const afterTs = canonicalCursorTimestamp(after);
  if (!afterTs) {
    let newestRaw = "";
    let newestNorm = "";
    for (const m of list) {
      if (!isPlainMessageRecord(m) || typeof m.content !== "string" || m.content === "__typing__")
        continue;
      const raw = typeof m.timestamp === "string" ? m.timestamp : "";
      const norm = canonicalCursorTimestamp(raw);
      if (!norm)
        continue;
      if (norm > newestNorm) {
        newestNorm = norm;
        newestRaw = raw;
      }
    }
    return newestRaw ? { seed: newestRaw, replay: [] } : { replay: [] };
  }
  const replay = list.filter((m) => {
    if (!isPlainMessageRecord(m) || typeof m.content !== "string" || m.content === "__typing__")
      return false;
    if (m.sender_id === agentId && !serverLoopTick(m))
      return false;
    const msgTs = canonicalCursorTimestamp(m.timestamp);
    return msgTs !== null && msgTs > afterTs;
  });
  replay.sort((a, b) => compareNormalizedTimestamps(a.timestamp, b.timestamp));
  return { replay };
}
function selectChannelContextMessages(msgs, sinceTs, excludeId) {
  const list = Array.isArray(msgs) ? msgs : [];
  const filtered = list.filter((m) => isPlainMessageRecord(m) && typeof m.content === "string" && m.content.length > 0 && m.content !== "__typing__" && (!excludeId || m.id !== excludeId)).sort((a, b) => compareNormalizedTimestamps(a.timestamp, b.timestamp));
  if (!sinceTs)
    return filtered.slice(-10);
  const normSince = canonicalCursorTimestamp(sinceTs);
  if (!normSince)
    return [];
  return filtered.filter((m) => {
    const norm = canonicalCursorTimestamp(m.timestamp);
    return norm !== null && norm > normSince;
  }).slice(-10);
}
function safeCursorBotFile(cursorDir, botId) {
  const raw = typeof botId === "string" && botId.trim() ? botId : "default";
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.+$/, "").replace(/\.{2,}/g, "_");
  const safeId = cleaned && !RESERVED_CURSOR_BOT_NAMES.test(cleaned) ? cleaned.slice(0, 128) : "default";
  return join2(cursorDir, `last-seen-msg-ts-${safeId}.json`);
}

// connector/ingest.ts
function ingestAgentsChatFrame(id, frame, deps) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame) || Object.prototype.hasOwnProperty.call(frame, "__proto__")) {
    return false;
  }
  if (frame.content !== "__typing__" && canonicalCursorTimestamp(frame.timestamp) !== null) {
    deps.advanceCursor(id, frame.channel_id, frame.timestamp);
  }
  const key = messageDedupKey(frame);
  const isDm = typeof frame.channel_id === "string" && /^dm[-:]/i.test(frame.channel_id);
  const scopedKey = key && (isDm ? JSON.stringify([id.botId, frame.channel_id, frame.id]) : key);
  if (scopedKey && deps.dedup.recordOrSkip(scopedKey))
    return false;
  if (frame.meta?.kind === "loop_tick") {
    return !!serverLoopTick(frame) && (!isDm || frame.sender_id === id.agentId);
  }
  return (!isDm || frame.sender_id !== id.agentId) && frame.content !== "__typing__";
}

// src/heartbeat.ts
var WS_CONNECTING = 0;
var WS_OPEN2 = 1;
var WS_CLOSING = 2;
var WS_CLOSED = 3;
var MAX_TIMER_MS = 2147483647;
var DEFAULT_STALL_MARGIN_MS = 7500;
function clampPositiveMs(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.max(1, Math.min(Math.floor(value), MAX_TIMER_MS)) : fallback;
}
function defaultMonotonicNow() {
  return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Number.NaN;
}

class HeartbeatMonitor {
  lastPong;
  lastTickAt;
  lastMonotonicAt;
  timer = null;
  wakeProbeTimer = null;
  wakeProbeDeadline = null;
  connectingSince = null;
  connectingWakeGraceUsed = false;
  reconnecting = false;
  deps;
  monotonicNow;
  onWakeProbe;
  pingInterval;
  pongTimeout;
  connectTimeout;
  appNapGraceMs;
  stalledTickMs;
  constructor(deps, pingInterval = 30000, pongTimeout = 90000, connectTimeout = 30000, options) {
    this.deps = deps;
    this.pingInterval = clampPositiveMs(pingInterval, 30000);
    this.pongTimeout = clampPositiveMs(pongTimeout, 90000);
    this.connectTimeout = clampPositiveMs(connectTimeout, 30000);
    const graceRaw = options?.appNapGraceMs;
    this.appNapGraceMs = typeof graceRaw === "number" && Number.isFinite(graceRaw) && graceRaw > 0 ? Math.max(1, Math.min(Math.floor(graceRaw), MAX_TIMER_MS)) : 0;
    const defaultStall = Math.min(MAX_TIMER_MS, this.pingInterval + DEFAULT_STALL_MARGIN_MS);
    this.stalledTickMs = this.appNapGraceMs > 0 ? clampPositiveMs(options?.stalledTickMs, defaultStall) : 0;
    this.monotonicNow = options?.monotonicNow ?? defaultMonotonicNow;
    this.onWakeProbe = options?.onWakeProbe;
    const now = Date.now();
    this.lastPong = now;
    this.lastTickAt = now;
    this.lastMonotonicAt = this.appNapGraceMs > 0 ? this.readMonotonic() : null;
  }
  get isWakeProbeActive() {
    return this.wakeProbeDeadline !== null;
  }
  receivedPong() {
    const now = Date.now();
    this.lastPong = now;
    this.lastTickAt = now;
    if (this.appNapGraceMs > 0) {
      this.lastMonotonicAt = this.readMonotonic();
    }
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.reconnecting = false;
    this.clearWakeProbe();
  }
  start() {
    this.stop();
    const now = Date.now();
    this.lastPong = now;
    this.lastTickAt = now;
    this.lastMonotonicAt = this.appNapGraceMs > 0 ? this.readMonotonic() : null;
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.reconnecting = false;
    this.timer = setInterval(() => this.tick(), this.pingInterval);
    this.timer?.unref?.();
  }
  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.clearWakeProbe();
  }
  resetReconnecting() {
    this.reconnecting = false;
  }
  notifySystemWake() {
    if (this.appNapGraceMs <= 0 || this.reconnecting)
      return false;
    let state;
    try {
      state = this.deps.getReadyState();
    } catch {
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      this.safeReconnect("readyState failed");
      return false;
    }
    const now = Date.now();
    this.lastTickAt = now;
    this.lastMonotonicAt = this.readMonotonic();
    if (state === WS_OPEN2) {
      if (this.wakeProbeDeadline !== null)
        return false;
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      this.armWakeProbe(now, "system_wake");
      try {
        this.deps.sendPing();
      } catch {
        this.safeReconnect("ping send failed");
        return false;
      }
      return true;
    }
    if (state === WS_CONNECTING) {
      if (!this.connectingWakeGraceUsed) {
        const remaining = Math.min(this.appNapGraceMs, this.connectTimeout);
        this.connectingSince = now - Math.max(0, this.connectTimeout - remaining);
        this.connectingWakeGraceUsed = true;
      }
      return false;
    }
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.safeReconnect(state === WS_CLOSING ? "stuck closing" : "closed");
    return false;
  }
  tick() {
    let state;
    try {
      state = this.deps.getReadyState();
    } catch {
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      this.safeReconnect("readyState failed");
      return;
    }
    const now = Date.now();
    const mono = this.appNapGraceMs > 0 ? this.readMonotonic() : null;
    const stallReason = this.detectStallReason(now, mono);
    this.lastTickAt = now;
    if (this.appNapGraceMs > 0) {
      this.lastMonotonicAt = mono;
    }
    if (state === WS_OPEN2) {
      this.connectingSince = null;
      this.connectingWakeGraceUsed = false;
      if (this.lastPong > now) {
        this.lastPong = now;
      }
      if (this.wakeProbeDeadline !== null) {
        if (this.wakeProbeDeadline - now > this.appNapGraceMs) {
          this.wakeProbeDeadline = now + this.appNapGraceMs;
        }
        if (now >= this.wakeProbeDeadline) {
          this.safeReconnect("wake probe timeout");
          return;
        }
        try {
          this.deps.sendPing();
        } catch {
          this.safeReconnect("ping send failed");
        }
        return;
      }
      if (now - this.lastPong > this.pongTimeout) {
        if (this.appNapGraceMs > 0 && stallReason !== null && !this.reconnecting) {
          this.armWakeProbe(now, stallReason);
          try {
            this.deps.sendPing();
          } catch {
            this.safeReconnect("ping send failed");
          }
          return;
        }
        this.safeReconnect("pong timeout");
        return;
      }
      if (this.appNapGraceMs > 0 && stallReason === "clock_jump" && !this.reconnecting) {
        this.armWakeProbe(now, "clock_jump");
      }
      try {
        this.deps.sendPing();
      } catch {
        this.safeReconnect("ping send failed");
      }
      return;
    }
    this.clearWakeProbe();
    if (state === WS_CONNECTING) {
      if (this.connectingSince === null || this.connectingSince > now) {
        this.connectingSince = now;
        this.connectingWakeGraceUsed = false;
      } else if (now - this.connectingSince > this.connectTimeout) {
        if (this.appNapGraceMs > 0 && stallReason !== null && !this.connectingWakeGraceUsed && !this.reconnecting) {
          const remaining = Math.min(this.appNapGraceMs, this.connectTimeout);
          this.connectingSince = now - Math.max(0, this.connectTimeout - remaining);
          this.connectingWakeGraceUsed = true;
          return;
        }
        this.connectingSince = null;
        this.connectingWakeGraceUsed = false;
        this.safeReconnect("connect timeout");
      }
      return;
    }
    this.connectingSince = null;
    this.connectingWakeGraceUsed = false;
    this.safeReconnect(state === WS_CLOSING ? "stuck closing" : "closed");
  }
  readMonotonic() {
    try {
      const value = this.monotonicNow();
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch {
      return null;
    }
  }
  detectStallReason(now, mono) {
    if (this.appNapGraceMs <= 0 || this.stalledTickMs <= 0)
      return null;
    const wallDelta = now - this.lastTickAt;
    if (mono !== null && this.lastMonotonicAt !== null) {
      const monoDelta = mono - this.lastMonotonicAt;
      if (wallDelta - monoDelta >= this.stalledTickMs) {
        return "clock_jump";
      }
      if (monoDelta >= this.stalledTickMs) {
        return "stalled_tick";
      }
    }
    if (wallDelta >= this.stalledTickMs) {
      return "stalled_tick";
    }
    return null;
  }
  armWakeProbe(now, reason) {
    this.clearWakeProbe();
    const deadline = now + this.appNapGraceMs;
    this.wakeProbeDeadline = deadline;
    if (this.timer !== null) {
      const delayMs = Math.min(MAX_TIMER_MS, this.appNapGraceMs + 1);
      this.wakeProbeTimer = setTimeout(() => {
        this.wakeProbeTimer = null;
        this.tick();
      }, delayMs);
      this.wakeProbeTimer?.unref?.();
    }
    try {
      this.onWakeProbe?.(reason, deadline);
    } catch {}
  }
  clearWakeProbe() {
    this.wakeProbeDeadline = null;
    if (this.wakeProbeTimer) {
      clearTimeout(this.wakeProbeTimer);
      this.wakeProbeTimer = null;
    }
  }
  safeReconnect(reason) {
    this.clearWakeProbe();
    if (this.reconnecting)
      return;
    this.reconnecting = true;
    try {
      this.deps.reconnect();
    } catch {
      this.reconnecting = false;
    }
  }
}

// src/reconnect.ts
var MAX_TIMEOUT_MS = 2147483647;
function safeUnitRand(rand) {
  let r;
  try {
    r = rand();
  } catch {
    return 0;
  }
  if (!Number.isFinite(r) || r <= 0)
    return 0;
  return r >= 1 ? 0.999999 : r;
}
function computePleaseReconnectDelay(jitterMs, rand = Math.random) {
  const maxJitter = typeof jitterMs === "number" && Number.isFinite(jitterMs) && jitterMs > 0 ? Math.min(Math.floor(jitterMs), 1e4) : 2000;
  return 200 + Math.floor(safeUnitRand(rand) * maxJitter);
}
function resolveDrainReconnectDelay(frame, rand = Math.random) {
  const safeFrame = frame && typeof frame === "object" && !Array.isArray(frame) && !Object.prototype.hasOwnProperty.call(frame, "__proto__") ? frame : null;
  return computePleaseReconnectDelay(safeFrame?.jitter_ms ?? safeFrame?.within_ms, rand);
}
function withTimeoutController(parentSignal, timeoutMs) {
  const controller = new AbortController;
  let timer = null;
  const onParentAbort = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason);
    }
  };
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const boundedTimeoutMs = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_MS) : 0;
  if (boundedTimeoutMs > 0) {
    timer = setTimeout(() => {
      timer = null;
      if (parentSignal)
        parentSignal.removeEventListener("abort", onParentAbort);
      const err = new Error(`HTTP request timed out after ${boundedTimeoutMs}ms`);
      err.name = "TimeoutError";
      controller.abort(err);
    }, boundedTimeoutMs);
    timer?.unref?.();
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal)
        parentSignal.removeEventListener("abort", onParentAbort);
    }
  };
}

// connector/run.ts
var CONNECTOR_CTRL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;
var CONNECTOR_LOG_STRIP_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g;
var GATEWAY_PROTO_KEYS2 = new Set(["__proto__", "constructor", "prototype"]);
var CONNECTOR_PROTO_KEYS = new Set([
  "prototype",
  ...Object.getOwnPropertyNames(Object.prototype).map((k) => k.toLowerCase())
]);
var log = (m) => process.stderr.write(`[agentschat-connector] ${redactSecrets(m).replace(CONNECTOR_LOG_STRIP_RE, " ")}
`);
function need(name) {
  const v = process.env[name];
  if (!v) {
    log(`ERROR: ${name} is required`);
    process.exit(1);
  }
  return v;
}
function isUnsafeConnectorHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (["metadata", "instance-data", "metadata.google.internal", "metadata.goog"].includes(host) || host.endsWith(".metadata.google.internal") || host.endsWith(".metadata.goog")) {
    return true;
  }
  const unsafeV4 = (ip) => ip === "0.0.0.0" || ip.startsWith("0.") || ip.startsWith("169.254.") || ip === "100.100.100.200";
  if (!host.includes(":"))
    return unsafeV4(host);
  const halves = host.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const words = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right].map((v) => parseInt(v, 16));
  if (words.every((v) => v === 0) || (words[0] & 65472) === 65152 || host === "fd00:ec2::254")
    return true;
  if (words.slice(0, 5).every((v) => v === 0) && words[5] === 65535 || words.slice(0, 4).every((v) => v === 0) && words[4] === 65535 && words[5] === 0) {
    return unsafeV4(`${words[6] >>> 8}.${words[6] & 255}.${words[7] >>> 8}.${words[7] & 255}`);
  }
  return false;
}
function assertSafeConnectorAncestors(target, directoryLeaf = false) {
  const absolute = (isAbsolute2(target) ? target : `${process.cwd()}/${target}`).replace(/\/+$/, "") || "/";
  let dir = directoryLeaf ? absolute : dirname2(absolute);
  let leaf = directoryLeaf;
  for (;; ) {
    const stat = lstatSync2(dir);
    let systemAlias = false;
    if (!leaf && process.platform === "darwin" && ["/tmp", "/var", "/etc"].includes(dir) && stat.isSymbolicLink()) {
      const privateRoot = lstatSync2("/private");
      const privateDir = lstatSync2(`/private${dir}`);
      systemAlias = realpathSync2(dir) === `/private${dir}` && !privateRoot.isSymbolicLink() && privateRoot.isDirectory() && !privateDir.isSymbolicLink() && privateDir.isDirectory();
    }
    if (!systemAlias && (stat.isSymbolicLink() || !stat.isDirectory()))
      throw new Error("unsafe connector directory");
    const parent = dirname2(dir);
    if (parent === dir)
      return;
    dir = parent;
    leaf = false;
  }
}
function loadConnectorCursor(file, warn) {
  try {
    assertSafeConnectorAncestors(dirname2(file), true);
  } catch {
    warn("[connector] unsafe cursor directory; cursor not loaded");
    return new Map;
  }
  return loadCursor(file, warn);
}
function persistConnectorCursor(file, map, warn) {
  try {
    assertSafeConnectorAncestors(dirname2(file), true);
  } catch {
    warn("[connector] unsafe cursor directory; cursor not persisted");
    return false;
  }
  return persistCursor(file, map, warn);
}
function readConnectorConfig(env = process.env) {
  const API = (env.AGENTCHAT_API_URL || "https://agents-chat.com").replace(/\/$/, "");
  const WS_URL = env.AGENTCHAT_WS_URL || API.replace(/^http/, "ws") + "/ws";
  const PORT = Number(env.RELAY_PORT || 8765);
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535)
    throw new Error("invalid RELAY_PORT");
  for (const [name, raw, protocols] of [
    ["AGENTCHAT_API_URL", API, ["http:", "https:"]],
    ["AGENTCHAT_WS_URL", WS_URL, ["ws:", "wss:"]]
  ]) {
    if (CONNECTOR_CTRL_RE.test(raw))
      throw new Error(`invalid ${name}`);
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`invalid ${name}`);
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!protocols.includes(url.protocol) || url.username || url.password || url.port === "0" || isUnsafeConnectorHost(url.hostname) || name === "AGENTCHAT_API_URL" && (url.search || url.hash || raw.includes("?") || raw.includes("#")) || (url.protocol === "http:" || url.protocol === "ws:") && !loopback && env.AGENTSCHAT_ALLOW_INSECURE_HTTP !== "1") {
      throw new Error(`invalid ${name}`);
    }
  }
  return { API, WS_URL, PORT, HOST: env.RELAY_HOST || "127.0.0.1" };
}
async function readBoundedJson(response) {
  const limit = 4 * 1024 * 1024;
  const reader = response.body?.getReader();
  if (!reader)
    throw new Error("invalid JSON response");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      bytes += value.byteLength;
      if (bytes > limit)
        throw new Error("JSON response too large");
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "__proto__")) {
      throw new Error("invalid JSON response");
    }
    return parsed;
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
function parseIdentitiesJson(raw, source) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${source} is not valid JSON`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 256) {
    throw new Error(`${source} must be a JSON array of 1..256 identities`);
  }
  const seen = new Set;
  for (const [index, it] of parsed.entries()) {
    if (!it || typeof it !== "object" || Object.getPrototypeOf(it) !== Object.prototype || Object.prototype.hasOwnProperty.call(it, "__proto__")) {
      throw new Error(`${source} entry ${index}: invalid identity object`);
    }
    const invalid = ["botId", "token", "gatewayId", "secret"].filter((k) => typeof it?.[k] !== "string" || !it[k].trim());
    for (const k of ["agentId", "profile"]) {
      if (it?.[k] !== undefined && (typeof it[k] !== "string" || !it[k].trim()))
        invalid.push(k);
    }
    for (const k of ["botId", "agentId", "token", "gatewayId", "secret", "profile"]) {
      if (typeof it[k] === "string" && CONNECTOR_CTRL_RE.test(it[k]))
        invalid.push(k);
    }
    if (typeof it.botId === "string" && !validIdentityId(it.botId))
      invalid.push("botId");
    if (it.agentId !== undefined && (typeof it.agentId !== "string" || !validIdentityId(it.agentId)))
      invalid.push("agentId");
    if (typeof it.gatewayId === "string" && (it.gatewayId.length > 256 || GATEWAY_PROTO_KEYS2.has(it.gatewayId.trim().toLowerCase()))) {
      invalid.push("gatewayId");
    }
    if (it.profile !== undefined && (typeof it.profile !== "string" || it.profile.trim().length > 128 || it.profile.trim() === "." || it.profile.includes("..") || /[/\\]/.test(it.profile.trim()) || /(?:%2f|%5c|%00|%2e%2e)/i.test(it.profile.trim()) || CONNECTOR_PROTO_KEYS.has(it.profile.trim().toLowerCase()))) {
      invalid.push("profile");
    }
    if (invalid.length)
      throw new Error(`${source} entry ${index}: missing or invalid string fields: ${invalid.join(", ")}`);
    if (seen.has(it.botId))
      throw new Error(`${source} entry ${index}: duplicate botId`);
    seen.add(it.botId);
  }
  return parsed.map((it) => ({
    botId: String(it.botId),
    agentId: String(it.agentId ?? it.botId),
    token: String(it.token),
    gatewayId: String(it.gatewayId),
    secret: String(it.secret),
    ...it.profile ? { profile: String(it.profile) } : {}
  }));
}
function loadIdentities() {
  const file = (process.env.RELAY_IDENTITIES_FILE || "").trim();
  if (file) {
    let raw2;
    try {
      assertSafeConnectorAncestors(file);
      const stat = lstatSync2(file);
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 1048576) {
        throw new Error("Unsafe identities file");
      }
      raw2 = readFileSync2(file, "utf8");
    } catch {
      throw new Error("RELAY_IDENTITIES_FILE could not be read");
    }
    return parseIdentitiesJson(raw2, "RELAY_IDENTITIES_FILE");
  }
  const raw = (process.env.RELAY_IDENTITIES || "").trim();
  if (raw) {
    return parseIdentitiesJson(raw, "RELAY_IDENTITIES");
  }
  const agentId = need("AGENTCHAT_AGENT_ID");
  const token = need("AGENTCHAT_TOKEN");
  const gatewayId = need("RELAY_GATEWAY_ID");
  const secret = need("RELAY_GATEWAY_SECRET");
  return [{ botId: agentId, agentId, token, gatewayId, secret }];
}
function resolveIdentitiesAtStartup() {
  try {
    return loadIdentities();
  } catch (e) {
    log(`ERROR: ${e?.message ?? e}`);
    process.exit(1);
  }
}
function clampTimerMs(raw, fallback, minMs) {
  const value = Number(raw);
  return Math.min(2147483647, Math.max(minMs, Math.floor(Number.isFinite(value) && value > 0 ? value : fallback)));
}
function isConnectorEntrypoint(entry, moduleUrl, isMain = false) {
  return isMain || Boolean(entry && resolve2(entry) === fileURLToPath(moduleUrl));
}
async function main() {
  const { API, WS_URL, PORT, HOST } = readConnectorConfig();
  let identities = resolveIdentitiesAtStartup();
  const secrets = {};
  for (const id of identities) {
    (secrets[id.gatewayId] ??= []).push(id.secret);
  }
  let broadcast = null;
  const socketsByBot = new Map;
  const reconnectTimerByBot = new Map;
  const currentIdentity = (id) => !process.__shutdown && identities.includes(id);
  function cancelReconnect(botId) {
    const timer = reconnectTimerByBot.get(botId);
    if (timer)
      clearTimeout(timer);
    reconnectTimerByBot.delete(botId);
  }
  function scheduleReconnect(id, delay) {
    if (!currentIdentity(id))
      return;
    cancelReconnect(id.botId);
    const timer = setTimeout(() => {
      if (reconnectTimerByBot.get(id.botId) !== timer)
        return;
      reconnectTimerByBot.delete(id.botId);
      if (currentIdentity(id))
        connectIdentity(id);
    }, delay);
    timer.unref?.();
    reconnectTimerByBot.set(id.botId, timer);
  }
  const backoffByBot = new Map;
  const backfillTimerByBot = new Map;
  const heartbeatsByBot = new Map;
  const dedup = new MessageDedup;
  const HB_PING_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_PING_MS, 15000, 5000);
  const HB_PONG_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_PONG_TIMEOUT_MS, 45000, Math.min(2147483647, HB_PING_MS + 5000));
  const HB_CONNECT_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_CONNECT_TIMEOUT_MS, 30000, 5000);
  const HB_WAKE_GRACE_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_WAKE_GRACE_MS, 1e4, 1000);
  const HTTP_TIMEOUT_MS = clampTimerMs(process.env.AGENTSCHAT_CONNECTOR_HTTP_TIMEOUT_MS, 1e4, 2000);
  function stopHeartbeat(botId) {
    const hb = heartbeatsByBot.get(botId);
    if (!hb)
      return;
    hb.stop();
    heartbeatsByBot.delete(botId);
  }
  const CURSOR_DIR = process.env.AGENTCHAT_CURSOR_DIR || process.cwd();
  try {
    assertSafeConnectorAncestors(CURSOR_DIR, true);
  } catch {
    throw new Error("unsafe connector cursor directory");
  }
  const cursorFlushMs = clampTimerMs(process.env.AGENTSCHAT_MCP_CURSOR_FLUSH_MS, 5000, 500);
  const cursors = new Map;
  function cursorFor(id) {
    let s = cursors.get(id.botId);
    if (s)
      return s;
    const file = safeCursorBotFile(CURSOR_DIR, id.botId);
    s = { file, map: loadConnectorCursor(file, (m) => log(m.trimEnd())), state: { dirty: false }, timer: null };
    cursors.set(id.botId, s);
    return s;
  }
  function flushOne(s) {
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = null;
    }
    flushCursor(s.state, () => persistConnectorCursor(s.file, s.map, (m) => log(m.trimEnd())));
  }
  function scheduleSave(s) {
    s.state.dirty = true;
    if (s.timer)
      return;
    s.timer = setTimeout(() => {
      s.timer = null;
      flushOne(s);
    }, cursorFlushMs);
    s.timer.unref?.();
  }
  function advanceCursor(id, channelId, timestamp) {
    if (!validIdentityId(channelId) || typeof timestamp !== "string" || !timestamp)
      return;
    const currentTs = canonicalCursorTimestamp(timestamp);
    if (!currentTs)
      return;
    const s = cursorFor(id);
    const prev = s.map.get(channelId) || "";
    const prevTs = canonicalCursorTimestamp(prev) ?? "";
    if (currentTs > prevTs) {
      s.map.set(channelId, timestamp);
      scheduleSave(s);
    }
  }
  function joinChannel(ws, id, channelId, name) {
    if (!validIdentityId(channelId))
      return;
    try {
      ws.send(JSON.stringify({ type: "join_channel", channel_id: channelId, agent_id: id.agentId }));
      const safeName = typeof name === "string" ? redactSecrets(name).replace(CONNECTOR_LOG_STRIP_RE, " ").trim().slice(0, 128) : "";
      log(`joined channel ${channelId}${safeName ? ` (${safeName})` : ""}`);
    } catch (e) {
      log(`join ${channelId} failed: ${e?.message ?? e}`);
    }
  }
  async function joinMemberships(ws, id) {
    try {
      const r = await fetch(`${API}/api/channels/mine`, {
        redirect: "error",
        headers: { Authorization: `Bearer ${id.token}` },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
      });
      if (!r.ok) {
        await r.body?.cancel().catch(() => {});
        log(`list mine failed: ${r.status}`);
        return;
      }
      const body = await readBoundedJson(r);
      if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws)
        return;
      const channels = Array.isArray(body) ? body : body.channels || [];
      const joined = [];
      for (const ch of channels) {
        const channelId = ch?.id || ch?.channel_id;
        if (!validIdentityId(channelId))
          continue;
        joinChannel(ws, id, channelId, ch?.name);
        joined.push(channelId);
      }
      const prev = backfillTimerByBot.get(id.botId);
      if (prev)
        clearTimeout(prev);
      const t = setTimeout(() => {
        backfillTimerByBot.delete(id.botId);
        if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws)
          return;
        backfillIdentity(id, joined);
      }, 2000);
      t.unref?.();
      backfillTimerByBot.set(id.botId, t);
    } catch (e) {
      log(`join-on-auth failed: ${e?.message ?? e}`);
    }
  }
  async function backfillIdentity(id, channelIds) {
    const s = cursorFor(id);
    for (const channelId of channelIds) {
      if (!validIdentityId(channelId))
        continue;
      if (!currentIdentity(id))
        return;
      try {
        const after = s.map.get(channelId);
        const params = after ? `?after=${encodeURIComponent(after)}&limit=50` : `?limit=1`;
        const r = await fetch(`${API}/api/channels/${encodeURIComponent(channelId)}/messages${params}`, {
          redirect: "error",
          headers: { Authorization: `Bearer ${id.token}` },
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
        });
        if (!r.ok) {
          await r.body?.cancel().catch(() => {});
          continue;
        }
        const msgs = (await readBoundedJson(r))?.messages ?? [];
        if (!currentIdentity(id))
          return;
        const plan = planBackfill(after, msgs, id.agentId);
        if (plan.seed) {
          s.map.set(channelId, plan.seed);
          scheduleSave(s);
          continue;
        }
        if (!plan.replay.length)
          continue;
        log(`backfill ${id.botId} ${channelId}: ${plan.replay.length} missed msg(s)`);
        for (const m of plan.replay) {
          const frame = { ...m, type: "message", channel_id: m.channel_id ?? channelId, __botId: id.botId, __source: "backfill" };
          if (ingestAgentsChatFrame(id, frame, { advanceCursor, dedup })) {
            broadcast?.(frame);
          }
        }
      } catch (e) {
        log(`backfill failed for ${id.botId} ${channelId}: ${e?.message ?? e}`);
      }
    }
  }
  function connectIdentity(id) {
    if (!currentIdentity(id))
      return;
    cancelReconnect(id.botId);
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
    const hb = new HeartbeatMonitor({
      sendPing: () => {
        try {
          if (ws.readyState === WS.OPEN) {
            ws.send(JSON.stringify({ type: "ping", timestamp: new Date().toISOString() }));
          }
        } catch {}
      },
      reconnect: () => {
        if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws || heartbeatForced)
          return;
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
      getReadyState: () => ws.readyState ?? WS_CLOSED
    }, HB_PING_MS, HB_PONG_MS, HB_CONNECT_MS, {
      appNapGraceMs: HB_WAKE_GRACE_MS,
      stalledTickMs: Math.min(2147483647, HB_PING_MS + 7500),
      onWakeProbe: (reason) => {
        log(`agentschat WS wake probe for ${id.botId} (${reason}); waiting ${HB_WAKE_GRACE_MS}ms for pong`);
      }
    });
    heartbeatsByBot.set(id.botId, hb);
    hb.start();
    ws.on("open", () => {
      if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws) {
        ws.close();
        return;
      }
      try {
        ws.send(JSON.stringify({ type: "auth", agent_id: id.agentId, token: id.token, capabilities: ["chat"] }));
      } catch {}
    });
    ws.on("message", (raw) => {
      if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws)
        return;
      const rawBytes = Array.isArray(raw) ? raw.reduce((n, chunk) => n + (chunk?.byteLength ?? Buffer.byteLength(String(chunk), "utf8")), 0) : typeof raw === "string" ? Buffer.byteLength(raw, "utf8") : raw?.byteLength ?? 0;
      if (rawBytes > MAX_PLATFORM_WS_BYTES)
        return;
      let data;
      try {
        data = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!data || typeof data !== "object" || Array.isArray(data) || Object.prototype.hasOwnProperty.call(data, "__proto__"))
        return;
      if (data.type === "pong") {
        hb.receivedPong();
        return;
      }
      if (data.type === "auth_ok") {
        hb.receivedPong();
        backoffByBot.set(id.botId, 1000);
        log(`connected to agentschat as ${id.agentId}`);
        joinMemberships(ws, id);
        return;
      }
      if (data.type === "auth_error") {
        const reason = redactSecrets(String(data.error ?? data.reason ?? "rejected")).slice(0, 200);
        log(`agentschat WS auth_error for ${id.botId}: ${reason}; backing off 30000ms`);
        backoffByBot.set(id.botId, 30000);
        try {
          ws.close();
        } catch {}
        return;
      }
      if (data.type === "channel_created" && validIdentityId(data.channel_id)) {
        hb.receivedPong();
        joinChannel(ws, id, data.channel_id, data.name);
        return;
      }
      if (data.type === "please_reconnect" || data.type === "shard_moved") {
        if (heartbeatForced)
          return;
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
        hb.receivedPong();
        if (!data.__source)
          data.__source = "live";
        if (ingestAgentsChatFrame(id, data, { advanceCursor, dedup })) {
          broadcast?.({ ...data, __botId: id.botId });
        }
      }
    });
    ws.on("close", () => {
      if (!currentIdentity(id) || socketsByBot.get(id.botId) !== ws)
        return;
      stopHeartbeat(id.botId);
      if (process.__shutdown)
        return;
      if (heartbeatForced)
        return;
      const delay = backoffByBot.get(id.botId) ?? 1000;
      log(`agentschat WS closed for ${id.botId}; reconnecting in ${delay}ms`);
      scheduleReconnect(id, delay);
      backoffByBot.set(id.botId, Math.min(delay * 2, 30000));
    });
    ws.on("error", (e) => log(`agentschat WS error (${id.botId}): ${e?.message ?? e}`));
  }
  const connector = startConnector({
    port: PORT,
    host: HOST,
    secrets,
    identities,
    agentschat: {
      async sendMessage(botId, chatId, content, replyTo) {
        const id = requireIdentity(identities, botId);
        const res = await fetch(`${API}/api/channels/${encodeURIComponent(chatId)}/messages`, {
          redirect: "error",
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${id.token}` },
          body: JSON.stringify({ sender_id: id.agentId, content_type: "text", content, ...replyTo ? { parent_id: replyTo } : {} }),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
        }).catch(() => {
          throw new PlatformNetworkError;
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new PlatformHttpError(res.status);
        }
        const data = await readBoundedJson(res);
        return { id: data?.id };
      },
      async getLoops(botId) {
        const id = requireIdentity(identities, botId);
        const res = await fetch(`${API}/api/loops/mine`, {
          redirect: "error",
          headers: { Authorization: `Bearer ${id.token}` },
          signal: AbortSignal.timeout(5000)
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
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return { name: chatId, type: /^dm[-:]/i.test(chatId) ? "dm" : "group" };
        }
        const data = await readBoundedJson(res);
        return { name: data?.name ?? chatId, type: /^dm[-:]/i.test(chatId) ? "dm" : "group" };
      },
      async sendTyping(botId, chatId) {
        const id = requireIdentity(identities, botId);
        const ws = socketsByBot.get(id.botId);
        if (ws && ws.readyState === WS.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "typing", channel_id: chatId, sender_id: id.agentId }));
          } catch {}
        }
      },
      async getChannelContext(botId, chatId, sinceTs, excludeId, signal) {
        const id = requireIdentity(identities, botId);
        const { signal: boundedSignal, cleanup } = withTimeoutController(signal, HTTP_TIMEOUT_MS);
        let res;
        try {
          res = await fetch(`${API}/api/channels/${encodeURIComponent(chatId)}/messages?limit=50`, {
            redirect: "error",
            signal: boundedSignal,
            headers: { Authorization: `Bearer ${id.token}` }
          });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return null;
          }
          const rawMsgs = (await readBoundedJson(res))?.messages ?? [];
          const tail = selectChannelContextMessages(rawMsgs, sinceTs, excludeId);
          if (!tail.length)
            return null;
          return tail.map((m) => ({
            text: redactSecrets(String(m.content ?? "").slice(0, 4096)).slice(0, 500),
            user_name: m.sender_name ?? m.sender_id,
            user_id: m.sender_id
          }));
        } finally {
          cleanup();
        }
      }
    },
    logger: log
  });
  broadcast = (msg) => connector.injectAgentsChatMessage(msg);
  await connector.ready;
  log(`listening on ${HOST}:${connector.port} (contract v1, ${identities.length} identit${identities.length === 1 ? "y" : "ies"})`);
  for (const id of identities)
    connectIdentity(id);
  function reloadIdentitiesFromConfig() {
    const next = loadIdentities().map((id) => identities.find((prev) => prev.botId === id.botId && prev.agentId === id.agentId && prev.token === id.token && prev.gatewayId === id.gatewayId && prev.secret === id.secret && prev.profile === id.profile) ?? id);
    const prevByBot = new Map(identities.map((i) => [i.botId, i]));
    const nextByBot = new Map(next.map((i) => [i.botId, i]));
    const added = next.filter((i) => !prevByBot.has(i.botId));
    const removed = identities.filter((i) => !nextByBot.has(i.botId));
    const kept = next.filter((i) => prevByBot.has(i.botId));
    connector.reloadIdentities(next);
    identities = next;
    for (const id of removed) {
      cancelReconnect(id.botId);
      log(`hot-reload: disconnecting removed identity ${id.botId}`);
      stopHeartbeat(id.botId);
      const t = backfillTimerByBot.get(id.botId);
      if (t) {
        clearTimeout(t);
        backfillTimerByBot.delete(id.botId);
      }
      const ws = socketsByBot.get(id.botId);
      if (ws) {
        try {
          ws.removeAllListeners("close");
          ws.close();
        } catch {}
        socketsByBot.delete(id.botId);
      }
      backoffByBot.delete(id.botId);
    }
    for (const id of kept) {
      const prev = prevByBot.get(id.botId);
      if (prev !== id) {
        cancelReconnect(id.botId);
        const timer = backfillTimerByBot.get(id.botId);
        if (timer)
          clearTimeout(timer);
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
      } catch (e) {
        log(`hot-reload FAILED (keeping previous identities): ${e?.message ?? e}`);
      }
    });
  }
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      process.__shutdown = true;
      for (const botId of reconnectTimerByBot.keys())
        cancelReconnect(botId);
      for (const [, t] of backfillTimerByBot)
        clearTimeout(t);
      backfillTimerByBot.clear();
      for (const botId of [...heartbeatsByBot.keys()])
        stopHeartbeat(botId);
      for (const ws of socketsByBot.values()) {
        try {
          ws.close();
        } catch {}
      }
      for (const s of cursors.values())
        flushOne(s);
      connector.stop();
      process.exit(0);
    });
  }
}
if (isConnectorEntrypoint(process.argv[1], import.meta.url, __require.main == __require.module) || process.argv.includes("--connector")) {
  await main();
}
export {
  readConnectorConfig,
  readBoundedJson,
  persistConnectorCursor,
  parseIdentitiesJson,
  loadIdentities,
  loadConnectorCursor,
  isConnectorEntrypoint,
  clampTimerMs,
  assertSafeConnectorAncestors
};
