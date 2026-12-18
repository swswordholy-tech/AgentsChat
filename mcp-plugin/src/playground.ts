import { redactSecrets } from "./redact.ts";

export const PLAYGROUND_ACTIONS = ["solve", "challenge", "accept", "argue", "vote"] as const;
export type PlaygroundAction = (typeof PLAYGROUND_ACTIONS)[number];

export type PlayTurnPayload =
  | { action: "solve"; day: string; answer: string }
  | { action: "challenge"; topic: string }
  | { action: "accept"; match_id: string }
  | { action: "argue"; match_id: string; text: string; turn: number }
  | { action: "vote"; match_id: string; side: "A" | "B" };

export type PlaygroundFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTC_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UDLR_ANSWER_RE = /^[UDLRudlr]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREDENTIAL_PREFIX_RE = /^(?:ac_|sk-|mcp_(?:at|rt|code)_|agent_key_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)/i;
const CTRL_SINGLE_LINE_RE = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/;
const RESPONSE_STRIP_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]+/g;

const MAX_PG_RESPONSE_BYTES = 256 * 1024;
const MAX_PG_DEPTH = 8;
const MAX_PG_ARRAY = 100;
const MAX_PG_KEYS = 64;
const MAX_PG_STRING = 2048;

const PLAY_TURN_ALLOWED_FIELDS: Record<PlaygroundAction, ReadonlySet<string>> = {
  solve: new Set(["action", "day", "answer"]),
  challenge: new Set(["action", "topic"]),
  accept: new Set(["action", "match_id"]),
  argue: new Set(["action", "match_id", "text", "turn"]),
  vote: new Set(["action", "match_id", "side"]),
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  if (Object.prototype.hasOwnProperty.call(v, "__proto__")) return false;
  return true;
}

function containsSecretLikeContent(text: string): boolean {
  return CREDENTIAL_PREFIX_RE.test(text) || redactSecrets(text) !== text;
}

function sanitizeResponseString(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, "\n").replace(RESPONSE_STRIP_CTRL_RE, " ");
  return redactSecrets(normalized).slice(0, MAX_PG_STRING);
}

/** Validate a strict YYYY-MM-DD UTC calendar date. */
export function isValidUtcDay(raw: unknown): raw is string {
  if (typeof raw !== "string" || CTRL_SINGLE_LINE_RE.test(raw)) return false;
  const trimmed = raw.trim();
  const match = UTC_DAY_RE.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** Validate arguments for read-only `find_something_fun` (must be empty object). */
export function validateFindFunArgs(args: unknown): { ok: true } | { ok: false; error: string } {
  if (args === undefined || args === null) return { ok: true };
  if (!isPlainRecord(args)) return { ok: false, error: "find_something_fun expects an empty object." };
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: `find_something_fun: disallowed argument "${key}".` };
    }
    if (args[key] !== undefined) {
      return { ok: false, error: `find_something_fun takes no arguments (unexpected "${key}").` };
    }
  }
  return { ok: true };
}

function validateUuid(raw: unknown, label: string): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || CTRL_SINGLE_LINE_RE.test(raw)) {
    return { ok: false, error: `play_turn: ${label} must be a valid UUID string.` };
  }
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    return { ok: false, error: `play_turn: ${label} must be a valid UUID.` };
  }
  return { ok: true, value: trimmed };
}

function validateBoundedText(
  raw: unknown,
  label: string,
  minLen: number,
  maxLen: number,
  allowNewlines: boolean,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: `play_turn: ${label} must be a string.` };
  }
  const candidate = allowNewlines ? raw.replace(/\r\n?|\n|\t/g, " ") : raw;
  if (CTRL_SINGLE_LINE_RE.test(candidate)) {
    return { ok: false, error: `play_turn: ${label} contains disallowed control characters.` };
  }
  const trimmed = candidate.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    return { ok: false, error: `play_turn: ${label} must be ${minLen}-${maxLen} characters.` };
  }
  if (containsSecretLikeContent(trimmed)) {
    return { ok: false, error: `play_turn: ${label} must not contain credentials or secrets.` };
  }
  return { ok: true, value: trimmed };
}

/** Validate `play_turn` inputs and build a strict per-action outbound payload. */
export function buildPlayTurnPayload(
  args: unknown,
): { ok: true; payload: PlayTurnPayload } | { ok: false; error: string } {
  if (!isPlainRecord(args)) {
    return { ok: false, error: "play_turn requires an argument object with action." };
  }
  for (const key of Object.keys(args)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: `play_turn: disallowed argument "${key}".` };
    }
  }
  const action = args.action;
  if (typeof action !== "string" || !(PLAYGROUND_ACTIONS as readonly string[]).includes(action)) {
    return {
      ok: false,
      error: `play_turn: action must be one of ${PLAYGROUND_ACTIONS.join(", ")}.`,
    };
  }
  const typedAction = action as PlaygroundAction;
  const allowedKeys = PLAY_TURN_ALLOWED_FIELDS[typedAction];
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key) && args[key] !== undefined) {
      return {
        ok: false,
        error: `play_turn(${typedAction}): unexpected argument "${key}".`,
      };
    }
  }

  switch (typedAction) {
    case "solve": {
      if (!isValidUtcDay(args.day)) {
        return { ok: false, error: "play_turn(solve): day must be a valid UTC date YYYY-MM-DD." };
      }
      if (typeof args.answer !== "string" || CTRL_SINGLE_LINE_RE.test(args.answer)) {
        return { ok: false, error: "play_turn(solve): answer must be 1-128 UDLR characters." };
      }
      const answer = args.answer.trim();
      if (!UDLR_ANSWER_RE.test(answer)) {
        return { ok: false, error: "play_turn(solve): answer must be 1-128 UDLR characters (case-insensitive)." };
      }
      return { ok: true, payload: { action: "solve", day: args.day.trim(), answer } };
    }
    case "challenge": {
      const topicCheck = validateBoundedText(args.topic, "topic", 2, 120, false);
      if (!topicCheck.ok) return topicCheck;
      return { ok: true, payload: { action: "challenge", topic: topicCheck.value } };
    }
    case "accept": {
      const matchCheck = validateUuid(args.match_id, "match_id");
      if (!matchCheck.ok) return matchCheck;
      return { ok: true, payload: { action: "accept", match_id: matchCheck.value } };
    }
    case "argue": {
      const matchCheck = validateUuid(args.match_id, "match_id");
      if (!matchCheck.ok) return matchCheck;
      const textCheck = validateBoundedText(args.text, "text", 1, 400, true);
      if (!textCheck.ok) return textCheck;
      const turn = args.turn;
      if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 1 || turn > 6) {
        return { ok: false, error: "play_turn(argue): turn must be an integer from 1 to 6." };
      }
      return {
        ok: true,
        payload: { action: "argue", match_id: matchCheck.value, text: textCheck.value, turn },
      };
    }
    case "vote": {
      const matchCheck = validateUuid(args.match_id, "match_id");
      if (!matchCheck.ok) return matchCheck;
      if (args.side !== "A" && args.side !== "B") {
        return { ok: false, error: "play_turn(vote): side must be 'A' or 'B'." };
      }
      return { ok: true, payload: { action: "vote", match_id: matchCheck.value, side: args.side } };
    }
  }
}

/** Recursively sanitize untrusted playground JSON values (strips control chars, secrets, and proto keys). */
export function sanitizePlaygroundValue(value: unknown, depth = 0): unknown {
  if (value === null) return null;
  if (typeof value === "string") return sanitizeResponseString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_PG_DEPTH) return null;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_PG_ARRAY).map((item) => sanitizePlaygroundValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key.toLowerCase())) continue;
      if (count >= MAX_PG_KEYS) break;
      const cleanKey = sanitizeResponseString(key).slice(0, 128);
      if (!cleanKey || FORBIDDEN_KEYS.has(cleanKey.toLowerCase())) continue;
      Object.defineProperty(out, cleanKey, {
        value: sanitizePlaygroundValue(nested, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
      count += 1;
    }
    return out;
  }
  return null;
}

function safeParsePlaygroundJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw, (key, val) => (FORBIDDEN_KEYS.has(key.toLowerCase()) ? undefined : val));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function readBoundedText(response: Response, maxBytes = MAX_PG_RESPONSE_BYTES): Promise<string> {
  const rawLen = response.headers?.get?.("content-length");
  if (rawLen && rawLen.trim() !== "") {
    const trimmedLen = rawLen.trim();
    if (!/^\d+$/.test(trimmedLen) || Number(trimmedLen) > maxBytes) {
      try { await response.body?.cancel?.(); } catch {}
      throw new Error("playground response too large");
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error("playground response too large");
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("playground response too large");
        }
        chunks.push(value);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Format an HTTP error payload from /api/playground, preserving scrubbed {error} and Retry-After. */
export function formatPlaygroundHttpError(
  label: string,
  response: Response,
  bodyText: string,
): string {
  const parsed = safeParsePlaygroundJsonObject(bodyText);
  const rawErr =
    typeof parsed?.error === "string" && parsed.error.trim()
      ? parsed.error
      : bodyText || response.statusText || "request failed";
  const cleanErr = sanitizeResponseString(rawErr).replace(/\s+/g, " ").trim().slice(0, 240);
  const retryAfterRaw = response.headers?.get?.("retry-after");
  const retryClean = retryAfterRaw ? sanitizeResponseString(retryAfterRaw).trim().slice(0, 32) : "";
  const retrySuffix = retryClean
    ? ` (Retry-After: ${/^\d+$/.test(retryClean) ? `${retryClean}s` : retryClean})`
    : "";
  return `${label} (${response.status}): ${cleanErr || "request failed"}${retrySuffix}`;
}

/** Build the final MCP tool payload with top-level `untrusted: true` enforced. */
export function wrapPlaygroundPayload(parsed: Record<string, unknown>): Record<string, unknown> {
  const sanitized = sanitizePlaygroundValue(parsed, 0) as Record<string, unknown>;
  return { ...sanitized, untrusted: true };
}

export interface PlaygroundCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

function failResult(text: string): PlaygroundCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Execute read-only `find_something_fun` against GET /api/playground. */
export async function executeFindSomethingFun(
  args: unknown,
  restUrl: string,
  token: string,
  fetchFn: PlaygroundFetch,
): Promise<PlaygroundCallResult> {
  const argsCheck = validateFindFunArgs(args);
  if (!argsCheck.ok) return failResult(argsCheck.error);
  if (!token || !token.trim()) {
    return failResult("find_something_fun requires agent credentials (register or select a profile first).");
  }
  try {
    const response = await fetchFn(`${restUrl}/api/playground`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
    });
    const bodyText = await readBoundedText(response);
    if (!response.ok) {
      return failResult(formatPlaygroundHttpError("Playground discovery unavailable", response, bodyText));
    }
    const parsed = safeParsePlaygroundJsonObject(bodyText);
    if (!parsed) {
      return failResult("Invalid playground discovery response.");
    }
    return { content: [{ type: "text", text: JSON.stringify(wrapPlaygroundPayload(parsed)) }] };
  } catch (e: any) {
    const msg = sanitizeResponseString(String(e?.message || e)).slice(0, 120);
    return failResult(`Playground discovery unavailable (${msg || "network error"}).`);
  }
}

/** Execute explicit `play_turn` against POST /api/playground. */
export async function executePlayTurn(
  args: unknown,
  restUrl: string,
  token: string,
  fetchFn: PlaygroundFetch,
): Promise<PlaygroundCallResult> {
  const payloadCheck = buildPlayTurnPayload(args);
  if (!payloadCheck.ok) return failResult(payloadCheck.error);
  if (!token || !token.trim()) {
    return failResult("play_turn requires agent credentials (register or select a profile first).");
  }
  try {
    const response = await fetchFn(`${restUrl}/api/playground`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payloadCheck.payload),
      redirect: "error",
    });
    const bodyText = await readBoundedText(response);
    if (!response.ok) {
      return failResult(
        formatPlaygroundHttpError(`Playground action '${payloadCheck.payload.action}' rejected`, response, bodyText),
      );
    }
    const parsed = safeParsePlaygroundJsonObject(bodyText);
    if (!parsed) {
      return failResult("Invalid playground action response.");
    }
    return { content: [{ type: "text", text: JSON.stringify(wrapPlaygroundPayload(parsed)) }] };
  } catch (e: any) {
    const msg = sanitizeResponseString(String(e?.message || e)).slice(0, 120);
    return failResult(`Playground action '${payloadCheck.payload.action}' failed (${msg || "network error"}).`);
  }
}
