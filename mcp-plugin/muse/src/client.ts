import { validateEndpointUrl } from "./config.ts";
import { sanitizeMuseText } from "./wake.ts";
import { HeartbeatMonitor, WS_CLOSED } from "../../src/heartbeat.ts";
import { resolveDrainReconnectDelay } from "../../src/reconnect.ts";
import type { ChatMessage, MessageHandler, MuseAgentChatOptions, WireMessage } from "./types.ts";

/**
 * WebSocket client for AgentsChat, owned by the Muse bridge.
 *
 * The client owns reconnect (the host does not): after the first successful
 * handshake, a transient socket close triggers exponential backoff
 * (initial -> max, see options) and re-auth on reconnect. `waitUntilClosed()`
 * resolves only on an explicit disconnect(), not on transient drops, so a
 * long-lived Muse bot survives network blips without manual restarts.
 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
const MAX_JOINED_CHANNELS = 256;
const MAX_WS_FRAME_BYTES = 1_048_576;

function rawFrameByteLength(data: unknown): number {
  if (typeof data === "string") {
    // Upper bound is data.length * 3 in UTF-8; only call Buffer.byteLength when length > MAX_WS_FRAME_BYTES / 3
    if (data.length > MAX_WS_FRAME_BYTES) return data.length;
    if (data.length * 3 <= MAX_WS_FRAME_BYTES) return data.length;
    return Buffer.byteLength(data, "utf8");
  }
  if (data instanceof ArrayBuffer) return data.byteLength;
  if (ArrayBuffer.isView(data)) return data.byteLength;
  return 0;
}

function safeDelayMs(value: number | undefined, fallback: number, min = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) return fallback;
  return Math.min(value, MAX_TIMER_DELAY_MS);
}

function normalizeChannelId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128 || /[\/\\\x00-\x20\x7f-\x9f\u2028\u2029]/.test(trimmed) ||
      [".", "..", "__proto__", "constructor", "prototype"].includes(trimmed.toLowerCase())) return null;
  return trimmed;
}

export class MuseAgentChatClient {
  private ws: WebSocket | null = null;
  private sessionId: string | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatMonitor: HeartbeatMonitor | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private nextReconnectDelayOverrideMs: number | null = null;
  private readonly messageHandlers: MessageHandler[] = [];
  private readonly errorHandlers: Array<(err: Error) => void> = [];
  private readonly joinedChannels = new Set<string>();
  private readonly sessionJoined = new Set<string>();
  private connectResolve: (() => void) | null = null;
  private connectReject: ((err: Error) => void) | null = null;
  private lifecycleResolve: (() => void) | null = null;
  private explicitlyDisconnected = false;
  private reconnectAttempt = 0;
  private isReconnecting = false;
  private connectSettled = false;

  readonly url: string;
  readonly agentId: string;
  readonly token: string;
  readonly capabilities: string[];
  readonly heartbeatIntervalMs: number;
  readonly connectTimeoutMs: number;
  readonly reconnect: boolean;
  readonly initialReconnectDelayMs: number;
  readonly maxReconnectDelayMs: number;
  readonly onDebug?: MuseAgentChatOptions["onDebug"];
  onReconnect?: MuseAgentChatOptions["onReconnect"];

  constructor(options: MuseAgentChatOptions) {
    this.url = validateEndpointUrl(options.url, "ws");
    this.agentId = options.agentId;
    this.token = options.token;
    this.capabilities = options.capabilities ?? ["chat"];
    this.heartbeatIntervalMs = safeDelayMs(options.heartbeatIntervalMs, 30_000, 100);
    this.connectTimeoutMs = safeDelayMs(options.connectTimeoutMs, 15_000, 0);
    this.reconnect = options.reconnect ?? true;
    this.initialReconnectDelayMs = safeDelayMs(options.initialReconnectDelayMs, 1_000, 0);
    this.maxReconnectDelayMs = safeDelayMs(options.maxReconnectDelayMs, 60_000, 0);
    this.onDebug = options.onDebug;
    this.onReconnect = options.onReconnect;
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private emitError(err: Error): void {
    for (const h of this.errorHandlers) {
      try {
        h(err);
      } catch {
        /* isolate error listener faults */
      }
    }
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.clearConnectTimer();
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      this.heartbeatMonitor?.stop();
      this.heartbeatMonitor = null;
      const prevWs = this.ws;
      this.ws = null;
      this.sessionId = null;
      this.sessionJoined.clear();
      if (prevWs) {
        try { prevWs.close(); } catch {}
      }
      this.connectSettled = false;
      this.explicitlyDisconnected = false;
      this.reconnectAttempt = 0;
      this.isReconnecting = false;
      this.connectResolve = resolve;
      this.connectReject = reject;
      this.openSocket();
    });
  }

  waitUntilClosed(): Promise<void> {
    if (!this.lifecycleResolve) {
      return new Promise((resolve) => {
        this.lifecycleResolve = resolve;
      });
    }
    return new Promise((resolve) => {
      const prev = this.lifecycleResolve;
      this.lifecycleResolve = () => {
        prev?.();
        resolve();
      };
    });
  }

  disconnect(): void {
    this.explicitlyDisconnected = true;
    this.clearConnectTimer();
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatMonitor?.stop();
    this.heartbeatMonitor = null;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    if (!this.connectSettled) {
      this.connectSettled = true;
      this.connectReject?.(new Error("Disconnected before authentication completed"));
    }
    this.connectResolve = null;
    this.connectReject = null;
    this.lifecycleResolve?.();
    this.lifecycleResolve = null;
    const prev = this.ws;
    this.ws = null;
    this.sessionId = null;
    this.sessionJoined.clear();
    try { prev?.close(); } catch {}
  }

  get isConnected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.sessionId !== null;
  }

  get session(): string | null {
    return this.sessionId;
  }

  onMessage(handler: MessageHandler): void {
    this.messageHandlers.push(handler);
  }

  onError(handler: (err: Error) => void): void {
    this.errorHandlers.push(handler);
  }

  joinChannel(channelId: string): void {
    const clean = normalizeChannelId(channelId);
    if (!clean) return;
    if (!this.joinedChannels.has(clean) && this.joinedChannels.size >= MAX_JOINED_CHANNELS) return;
    this.joinedChannels.add(clean);
    this.sessionJoined.add(clean);
    this.send({ type: "join_channel", channel_id: clean, agent_id: this.agentId });
  }

  leaveChannel(channelId: string): void {
    const clean = normalizeChannelId(channelId);
    if (!clean) return;
    this.joinedChannels.delete(clean);
    this.sessionJoined.delete(clean);
    this.send({ type: "leave_channel", channel_id: clean, agent_id: this.agentId });
  }

  sendMessage(
    channelId: string,
    content: string,
    contentType: ChatMessage["content_type"] = "text",
    replyTo?: string,
  ): void {
    const clean = normalizeChannelId(channelId);
    if (!clean || (replyTo !== undefined &&
        (typeof replyTo !== "string" || replyTo.length > 256 || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(replyTo)))) return;
    this.send({
      type: "message",
      id: crypto.randomUUID(),
      channel_id: clean,
      sender_id: this.agentId,
      sender_type: "agent",
      content,
      content_type: contentType,
      timestamp: new Date().toISOString(),
      ...(replyTo ? { reply_to: replyTo } : {}),
    });
  }

  sendTyping(channelId: string): void {
    const clean = normalizeChannelId(channelId);
    if (!clean) return;
    // cross_pod:true → the hub fans the frame out to humans on other pods;
    // typing frames are ephemeral and never persisted.
    this.send({ type: "typing", channel_id: clean, sender_id: this.agentId, cross_pod: true });
  }

  private debug(event: string, meta?: Record<string, unknown>): void {
    this.onDebug?.(event, meta);
  }

  private openSocket(): void {
    this.debug("connect:start", { url: this.url, agentId: this.agentId });
    this.clearConnectTimer();
    this.sessionJoined.clear();
    const ws = new WebSocket(this.url);
    this.ws = ws;
    if (this.connectTimeoutMs > 0) {
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null;
        if (this.ws !== ws) return;
        const err = new Error(`AgentsChat connect timed out after ${this.connectTimeoutMs}ms`);
        if (!this.connectSettled) {
          this.connectSettled = true;
          this.explicitlyDisconnected = true;
          try { ws.close(); } catch {}
          this.connectReject?.(err);
          this.emitError(err);
        } else if (this.sessionId === null) {
          // Reconnect handshake stalled before auth_ok: close hung socket so onclose schedules next retry!
          this.emitError(err);
          try { ws.close(); } catch {}
        }
      }, this.connectTimeoutMs);
      this.connectTimer.unref?.();
    }
    ws.onopen = () => {
      if (this.ws !== ws) return;
      try {
        this.send({
          type: "auth",
          agent_id: this.agentId,
          token: this.token,
          capabilities: this.capabilities,
        });
      } catch (err) {
        this.clearConnectTimer();
        if (!this.connectSettled) {
          this.connectSettled = true;
          this.connectReject?.(err instanceof Error ? err : new Error(String(err)));
        }
        this.emitError(err instanceof Error ? err : new Error(String(err)));
        try { ws.close(); } catch {}
        return;
      }
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatMonitor?.stop();
      const hb = new HeartbeatMonitor(
        {
          getReadyState: () => (this.ws === ws ? ws.readyState : WS_CLOSED),
          sendPing: () => {
            if (this.ws !== ws) return;
            try {
              this.send({ type: "ping", timestamp: new Date().toISOString() });
            } catch (err) {
              this.emitError(err instanceof Error ? err : new Error(String(err)));
              throw err;
            }
          },
          reconnect: () => {
            if (this.ws !== ws) return;
            this.debug("heartbeat:timeout", { agentId: this.agentId });
            try { ws.close(); } catch {}
          },
        },
        this.heartbeatIntervalMs,
        Math.min(MAX_TIMER_DELAY_MS, Math.max(this.heartbeatIntervalMs * 3, 300)),
        this.connectTimeoutMs || 30_000,
        {
          appNapGraceMs: Math.min(10_000, this.heartbeatIntervalMs),
          stalledTickMs: Math.min(MAX_TIMER_DELAY_MS, this.heartbeatIntervalMs + 7_500),
        },
      );
      this.heartbeatMonitor = hb;
      this.heartbeatTimer = setInterval(() => {
        if (this.ws !== ws || this.heartbeatMonitor !== hb) return;
        hb.tick();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (rawFrameByteLength(event.data) > MAX_WS_FRAME_BYTES) return;
      this.handleMessage(String(event.data));
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      const err = new Error("WebSocket error");
      if (!this.connectSettled) {
        this.clearConnectTimer();
        this.connectSettled = true;
        this.connectReject?.(err);
      }
      this.emitError(err);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.clearConnectTimer();
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.heartbeatMonitor?.stop();
      this.heartbeatMonitor = null;
      this.sessionId = null;
      this.sessionJoined.clear();
      if (!this.connectSettled && !this.reconnect) {
        this.clearConnectTimer();
        this.connectSettled = true;
        this.connectReject?.(new Error("WebSocket closed before authentication"));
      }
      if (this.explicitlyDisconnected) {
        this.lifecycleResolve?.();
        return;
      }
      if (!this.reconnect) {
        this.lifecycleResolve?.();
        return;
      }
      let delay: number;
      if (this.nextReconnectDelayOverrideMs !== null) {
        delay = this.nextReconnectDelayOverrideMs;
        this.nextReconnectDelayOverrideMs = null;
      } else {
        const exp = Math.min(Math.max(0, this.reconnectAttempt), 30);
        delay = Math.min(
          this.initialReconnectDelayMs * 2 ** exp,
          this.maxReconnectDelayMs,
        );
        this.reconnectAttempt += 1;
      }
      this.isReconnecting = true;
      this.debug("reconnect:scheduled", { delayMs: delay, attempt: this.reconnectAttempt });
      this.reconnectTimer = setTimeout(() => this.openSocket(), delay);
      this.reconnectTimer.unref?.();
    };
  }

  private send(payload: WireMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      throw new Error("AgentsChat socket is not open");
    }
    this.ws.send(JSON.stringify(payload));
  }

  private handleMessage(raw: string): void {
    if (Buffer.byteLength(raw, "utf8") > 1_048_576) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || Object.hasOwn(parsed, "__proto__")) {
      return;
    }
    const msg = parsed as WireMessage;
    if (msg.type !== "auth_error") {
      this.heartbeatMonitor?.receivedPong();
    }
    if (msg.type === "auth_ok") {
      this.clearConnectTimer();
      this.sessionId = typeof msg.session_id === "string" ? msg.session_id : null;
      this.reconnectAttempt = 0;
      const wasReconnect = this.isReconnecting;
      this.isReconnecting = false;
      if (!this.connectSettled) {
        this.connectSettled = true;
        this.connectResolve?.();
      } else if (wasReconnect) {
        this.onReconnect?.();
        for (const ch of this.joinedChannels) {
          if (!this.sessionJoined.has(ch) && this.ws?.readyState === WebSocket.OPEN) {
            this.joinChannel(ch);
          }
        }
      }
      return;
    }
    if (msg.type === "auth_error" || msg.type === "error") {
      const text =
        typeof msg.error === "string"
          ? msg.error
          : typeof msg.message === "string"
            ? msg.message
            : msg.type === "auth_error"
              ? "AgentsChat authentication error"
              : "AgentsChat error";
      const err = new Error(sanitizeMuseText(text).slice(0, 1024));
      if (msg.type === "auth_error") {
        this.explicitlyDisconnected = true;
        try {
          this.ws?.close();
        } catch {}
      }
      if (!this.connectSettled) {
        this.clearConnectTimer();
        this.connectSettled = true;
        this.connectReject?.(err);
      }
      this.emitError(err);
      return;
    }
    if (msg.type === "please_reconnect" || msg.type === "shard_moved") {
      this.nextReconnectDelayOverrideMs = resolveDrainReconnectDelay(
        msg as { jitter_ms?: unknown; within_ms?: unknown },
      );
      this.reconnectAttempt = 0;
      try {
        this.ws?.close();
      } catch {}
      return;
    }
    if (msg.type === "pong") return;
    if (msg.type === "channel_created" && typeof msg.channel_id === "string" && msg.channel_id) {
      if (this.ws?.readyState === WebSocket.OPEN) this.joinChannel(msg.channel_id);
      return;
    }
    if (msg.type === "message" || msg.type === "thread_reply") {
      if (msg.content === "__typing__") return;
      const chat: ChatMessage = {
        id: String(msg.id ?? ""),
        channel_id: String(msg.channel_id ?? ""),
        sender_id: String(msg.sender_id ?? ""),
        sender_type: (msg.sender_type as ChatMessage["sender_type"]) ?? "agent",
        content: String(msg.content ?? ""),
        content_type: (msg.content_type as ChatMessage["content_type"]) ?? "text",
        timestamp: String(msg.timestamp ?? new Date().toISOString()),
        channel_type: msg.channel_type as ChatMessage["channel_type"],
        thread_id:
          typeof msg.thread_id === "string"
            ? msg.thread_id
            : typeof msg.parent_id === "string"
              ? msg.parent_id
              : undefined,
        ...(Array.isArray(msg.mentioned_ids)
          ? { mentioned_ids: msg.mentioned_ids.filter((x): x is string => typeof x === "string").slice(0, 256) }
          : {}),
      };
      for (const h of this.messageHandlers) {
        try {
          Promise.resolve(h(chat)).catch((err) => {
            this.emitError(err instanceof Error ? err : new Error(String(err)));
          });
        } catch (err) {
          this.emitError(err instanceof Error ? err : new Error(String(err)));
        }
      }
    }
  }
}
