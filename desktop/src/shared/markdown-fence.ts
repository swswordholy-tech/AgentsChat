/**
 * Linear-Time Safe Markdown Fencing & Transcript Export Helpers.
 *
 * Absorbed from Orca's `src/shared/browser/annotations/browser-annotation-output.ts`:
 * - `maxBacktickRunLength(text)` runs in strict O(N) linear time without regex
 *   backtracking or `Math.max(...array)` call-stack overflow on huge inputs.
 * - `fenceMarkdownBlock(content, lang)` guarantees a fence strictly longer than
 *   any embedded backtick run (`max(3, maxRun + 1)`), preventing user/agent
 *   messages containing triple backticks from escaping fenced blocks.
 *
 * Pure TypeScript — zero runtime `"electron"` imports.
 */

import { scrubNotificationText } from "../notification-policy.js";

const BIDI_AND_NULL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Compute the longest contiguous run of backtick (`\``) characters in O(N) time
 * and O(1) extra memory (no regex allocation, no spread-argument stack overflow).
 */
export function maxBacktickRunLength(text: string): number {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 96 /* '`' */) {
      curRun++;
      if (curRun > maxRun) maxRun = curRun;
    } else if (curRun > 0) {
      curRun = 0;
    }
  }
  return maxRun;
}

/**
 * Wrap arbitrary text inside a Markdown fenced code block whose delimiter is
 * strictly longer than any embedded backtick sequence.
 */
export function fenceMarkdownBlock(content: string, lang = ""): string {
  const safeLang = String(lang || "").replace(/[^A-Za-z0-9._+-]/g, "").slice(0, 32);
  const safeBody = String(content ?? "").replace(BIDI_AND_NULL_RE, "");
  const fence = "`".repeat(Math.max(3, maxBacktickRunLength(safeBody) + 1));
  const trailingNewline = safeBody.endsWith("\n") ? "" : "\n";
  return `${fence}${safeLang}\n${safeBody}${trailingNewline}${fence}`;
}

export interface ExportableTranscriptMessage {
  readonly senderName?: string | null;
  readonly senderId: string;
  readonly timestamp?: string;
  readonly content: string;
}

/**
 * Render a chat transcript into safe, non-escaping Markdown with optional
 * secret redaction and linear-time backtick fencing.
 */
export function formatSafeMarkdownTranscript(
  roomTitle: string,
  messages: readonly ExportableTranscriptMessage[],
  opts: { readonly exportedAtIso?: string; readonly redactSecrets?: boolean; readonly maxBodyChars?: number } = {},
): string {
  const safeTitle = scrubNotificationText(roomTitle || "Local Room", 120) || "Local Room";
  const exportedAt = opts.exportedAtIso ?? new Date().toISOString();
  const maxBodyChars = Math.max(128, Math.min(65_536, Math.floor(opts.maxBodyChars ?? 8_192)));
  const lines: string[] = [
    `# ${safeTitle}`,
    "",
    `> Exported from AgentsChat Desktop Local Server (${exportedAt})`,
    "",
    "---",
    "",
  ];

  for (const msg of messages) {
    const sender = scrubNotificationText(msg.senderName || msg.senderId || "unknown", 64) || "unknown";
    const ts = scrubNotificationText(msg.timestamp || "", 40);
    const rawBody = String(msg.content ?? "").slice(0, maxBodyChars).replace(BIDI_AND_NULL_RE, "");
    const body = opts.redactSecrets ? scrubNotificationText(rawBody, maxBodyChars) : rawBody;

    lines.push(ts ? `### ${sender} (${ts})` : `### ${sender}`);
    lines.push("");
    if (body.includes("```") || body.includes("\n")) {
      lines.push(fenceMarkdownBlock(body, "text"));
    } else {
      lines.push(body || "_(empty)_");
    }
    lines.push("");
  }

  return lines.join("\n");
}
