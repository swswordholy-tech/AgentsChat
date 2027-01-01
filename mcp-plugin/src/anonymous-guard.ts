/**
 * Centralized guard and diagnostics for anonymous (unauthenticated) MCP sessions.
 *
 * When agentschat-mcp starts or transitions into anonymous mode (e.g., no declared
 * profile, default profile.json collision, profile lock held by another active
 * process/bridge, unbound per-call session, or disconnect_profile), tools that
 * require agent credentials must fail closed locally with an actionable message
 * instead of firing empty `Authorization: Bearer ` requests that return opaque
 * HTTP 401/404 responses (`POST /messages` -> 401, `GET /api/account/` -> 404).
 */

export const ANONYMOUS_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  // Identity & profile lifecycle
  "whoami",
  "connect_profile",
  "switch_profile",
  "disconnect_profile",
  // Meta / progressive tool discovery
  "list_tool_groups",
  "load_tool_group",
  "invoke_extended_tool",
  // Local or intentionally public read-only tools (list_skills / load_skill enforce
  // auth internally when requesting channel or personal scope)
  "list_skills",
  "load_skill",
  "list_voices",
  "browse_bot_market",
  "get_bot_rental_listing",
  "list_moments",
]);

const UNSAFE_REASON_CHARS_RE = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g;

export function sanitizeAnonymousReason(reason: unknown): string {
  if (typeof reason !== "string") return "";
  return reason
    .replace(UNSAFE_REASON_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 320);
}

export function isAnonymousAuthMissing(state: {
  anonymousMode: boolean;
  agentId: string;
  token: string;
}): boolean {
  return state.anonymousMode || !state.agentId.trim() || !state.token.trim();
}

export function requiresAuthenticatedProfile(toolName: string): boolean {
  return !ANONYMOUS_ALLOWED_TOOLS.has(toolName);
}

export function isLockConflictAnonymousReason(reason: string): boolean {
  return /\balready locked\b|\bin use by active process\b|\bactive lock\b/i.test(reason);
}

export function formatAnonymousAuthError(toolName: string, reason?: string): string {
  const cleanTool = typeof toolName === "string" && toolName.trim() ? toolName.trim() : "This tool";
  const cleanReason = sanitizeAnonymousReason(reason);
  const lockConflict = isLockConflictAnonymousReason(cleanReason);
  const fixLine = lockConflict
    ? `Fix: call connect_profile(profile_name="<idle-profile>") or switch_profile, release the lock via disconnect_profile in the other window, or launch this child MCP with --profile <name> --tool-only if a wake bridge already holds the WebSocket.`
    : `Fix: call connect_profile(profile_name="<name>") or switch_profile, or launch with --profile <name>. Call whoami to inspect current state.`;

  const lines = [
    `${cleanTool} requires an authenticated AgentsChat profile (currently in anonymous mode — no agent_id/token loaded).`,
  ];
  if (cleanReason) {
    lines.push(`Reason: ${cleanReason}`);
  }
  lines.push(fixLine);
  return lines.join("\n");
}

export function formatAnonymousWhoamiNote(reason?: string): {
  authLine: string;
  claimedLine: string;
  reasonLine: string;
} {
  const cleanReason = sanitizeAnonymousReason(reason);
  return {
    authLine: "REST auth: none (anonymous mode)",
    claimedLine: "Claimed: n/a (anonymous mode — no profile loaded)",
    reasonLine: cleanReason ? `Anonymous reason: ${cleanReason}` : "",
  };
}
