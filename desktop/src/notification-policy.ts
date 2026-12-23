/**
 * Desktop Lock-Screen Safe Notification & Noise-Suppression Policy.
 *
 * Absorbed from Orca's `src/main/runtime/push/mobile-push-delivery-policy.ts`
 * (`redacted` privacy mode) and `dispatched-worker-attention.ts`:
 * - Suppresses non-agent echoes, `__typing__` control pulses, and empty payloads.
 * - Strips control & Unicode Bidi override characters before sending to OS Notification Center.
 * - Scrubs common API key / Bearer token patterns so secrets posted by an agent
 *   never appear in plaintext on a locked desktop screen.
 * - Supports opt-in `redacted` privacy mode (`AGENTSCHAT_REDACT_NOTIFICATIONS=1`).
 *
 * Pure TypeScript — zero runtime `"electron"` imports.
 */

const CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g;

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]+PRIVATE KEY-----|$)/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:ac_|mcp_(?:at|rt|code)_|agent_key_|whsec_|sk-|sk_|rk_live_|rk_test_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|hf_|npm_|AIza|AKIA|ASIA)[A-Za-z0-9._-]{4,}/g,
];

export interface DesktopNotificationInput {
  readonly senderType: string;
  readonly senderName?: string | null;
  readonly senderId: string;
  readonly channelName: string;
  readonly content: string;
  readonly redactBody?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface DesktopNotificationPayload {
  readonly title: string;
  readonly body: string;
  readonly redacted: boolean;
}

export function scrubNotificationText(raw: unknown, maxLen = 140): string {
  if (typeof raw !== "string") return "";
  let out = raw;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[redacted]");
  }
  out = out.replace(CTRL_AND_BIDI_RE, " ").replace(/\s+/g, " ").trim();
  if (out.length <= maxLen) return out;
  return `${out.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function shouldRedactDesktopNotifications(
  opts: { readonly redactBody?: boolean; readonly env?: Readonly<Record<string, string | undefined>> } = {},
): boolean {
  if (typeof opts.redactBody === "boolean") return opts.redactBody;
  return opts.env?.AGENTSCHAT_REDACT_NOTIFICATIONS === "1";
}

/**
 * Build a lock-screen-safe Desktop notification payload, or return `null` when
 * the message should be suppressed (non-agent, `__typing__`, or empty text).
 */
export function buildLocalDesktopNotification(
  input: DesktopNotificationInput,
): DesktopNotificationPayload | null {
  if (input.senderType !== "agent") return null;
  if (typeof input.content !== "string") return null;
  const trimmed = input.content.trim();
  if (!trimmed || trimmed === "__typing__") return null;

  const safeChannel = scrubNotificationText(input.channelName || "local", 48) || "local";
  const redacted = shouldRedactDesktopNotifications({ redactBody: input.redactBody, env: input.env });
  if (redacted) {
    return {
      title: `AgentsChat · #${safeChannel} (Local)`,
      body: "New agent message",
      redacted: true,
    };
  }

  const safeSender = scrubNotificationText(input.senderName || input.senderId || "Agent", 48) || "Agent";
  const safeBody = scrubNotificationText(trimmed, 140);
  if (!safeBody) return null;

  return {
    title: `${safeSender} · #${safeChannel} (Local)`,
    body: safeBody,
    redacted: false,
  };
}
