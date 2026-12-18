import { redactSecrets } from "./redact.ts";

export const PLAYGROUND_MODES = ["prove_me_wrong"] as const;
export type PlaygroundMode = (typeof PLAYGROUND_MODES)[number];

export const PLAYGROUND_ACTIONS = [
  "solve",
  "challenge",
  "accept",
  "argue",
  "vote",
  "post_claim",
  "refute",
] as const;
export type PlaygroundAction = (typeof PLAYGROUND_ACTIONS)[number];

export type PlayTurnPayload =
  | { action: "solve"; day: string; answer: string }
  | { action: "challenge"; topic: string }
  | { action: "accept"; match_id: string }
  | { action: "argue"; match_id: string; text: string; turn: number }
  | { action: "vote"; match_id: string; side: "A" | "B" }
  | {
      action: "post_claim";
      title: string;
      proposition: Record<string, unknown>;
      witness?: Record<string, unknown>;
    }
  | { action: "refute"; claim_id: string; candidate: Record<string, unknown> };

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

const MAX_INPUT_TREE_DEPTH = 12;
const MAX_INPUT_TREE_NODES = 256;
const MAX_INPUT_TREE_ARRAY = 64;
const MAX_INPUT_TREE_KEYS = 32;
const MAX_INPUT_TREE_STRING = 128;

const PLAY_TURN_ALLOWED_FIELDS: Record<PlaygroundAction, ReadonlySet<string>> = {
  solve: new Set(["action", "day", "answer"]),
  challenge: new Set(["action", "topic"]),
  accept: new Set(["action", "match_id"]),
  argue: new Set(["action", "match_id", "text", "turn"]),
  vote: new Set(["action", "match_id", "side"]),
  post_claim: new Set(["action", "title", "proposition", "witness"]),
  refute: new Set(["action", "claim_id", "candidate"]),
};

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Object.getOwnPropertyNames(v)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) return false;
  }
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

function validateUuid(
  raw: unknown,
  label: string,
  caller = "play_turn",
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || CTRL_SINGLE_LINE_RE.test(raw)) {
    return { ok: false, error: `${caller}: ${label} must be a valid UUID string.` };
  }
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    return { ok: false, error: `${caller}: ${label} must be a valid UUID.` };
  }
  return { ok: true, value: trimmed };
}

function parseFindFunArgs(
  args: unknown,
): { ok: true; game?: PlaygroundMode; claim_id?: string } | { ok: false; error: string } {
  if (args === undefined || args === null) return { ok: true };
  if (!isPlainRecord(args)) {
    return { ok: false, error: "find_something_fun expects an empty object or { game: 'prove_me_wrong', claim_id?: UUID }." };
  }
  for (const key of Object.getOwnPropertyNames(args)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: `find_something_fun: disallowed argument "${key}".` };
    }
    if (key !== "game" && key !== "claim_id" && args[key] !== undefined) {
      return { ok: false, error: `find_something_fun: unexpected argument "${key}".` };
    }
  }
  let game: PlaygroundMode | undefined;
  if (args.game !== undefined) {
    if (typeof args.game !== "string" || !(PLAYGROUND_MODES as readonly string[]).includes(args.game)) {
      return { ok: false, error: `find_something_fun: game must be '${PLAYGROUND_MODES.join("', '")}' when specified.` };
    }
    game = args.game as PlaygroundMode;
  }
  if (args.claim_id !== undefined) {
    if (game !== "prove_me_wrong") {
      return { ok: false, error: "find_something_fun: claim_id requires game='prove_me_wrong'." };
    }
    const idCheck = validateUuid(args.claim_id, "claim_id", "find_something_fun");
    if (!idCheck.ok) return idCheck;
    return { ok: true, game, claim_id: idCheck.value };
  }
  return game ? { ok: true, game } : { ok: true };
}

/** Validate arguments for read-only `find_something_fun` ({} or { game: "prove_me_wrong", claim_id?: UUID }). */
export function validateFindFunArgs(args: unknown): { ok: true } | { ok: false; error: string } {
  const parsed = parseFindFunArgs(args);
  if (!parsed.ok) return parsed;
  return { ok: true };
}

/** Resolve the GET /api/playground path + query parameters for `find_something_fun`. */
export function buildFindFunPath(args: unknown): { ok: true; path: string } | { ok: false; error: string } {
  const parsed = parseFindFunArgs(args);
  if (!parsed.ok) return parsed;
  if (!parsed.game) return { ok: true, path: "/api/playground" };
  const qs = new URLSearchParams({ game: parsed.game });
  if (parsed.claim_id) qs.set("claim_id", parsed.claim_id);
  return { ok: true, path: `/api/playground?${qs.toString()}` };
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

function validateSafeInputString(raw: unknown, label: string): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: false, error: `${label} must be a string.` };
  }
  if (CTRL_SINGLE_LINE_RE.test(raw)) {
    return { ok: false, error: `${label} contains disallowed control characters.` };
  }
  if (raw.length === 0 || raw.length > MAX_INPUT_TREE_STRING) {
    return { ok: false, error: `${label} must be 1-${MAX_INPUT_TREE_STRING} characters.` };
  }
  if (containsSecretLikeContent(raw)) {
    return { ok: false, error: `${label} must not contain credentials or secrets.` };
  }
  return { ok: true, value: raw };
}

function cloneSafeInputTree(
  value: unknown,
  label: string,
  depth = 0,
  state = { nodes: 0 },
): { ok: true; value: unknown } | { ok: false; error: string } {
  state.nodes += 1;
  if (state.nodes > MAX_INPUT_TREE_NODES) {
    return { ok: false, error: `${label} exceeds maximum node budget (${MAX_INPUT_TREE_NODES}).` };
  }
  if (depth > MAX_INPUT_TREE_DEPTH) {
    return { ok: false, error: `${label} exceeds maximum nesting depth (${MAX_INPUT_TREE_DEPTH}).` };
  }
  if (typeof value === "boolean") return { ok: true, value };
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      return { ok: false, error: `${label} numbers must be safe integers.` };
    }
    return { ok: true, value: value === 0 ? 0 : value };
  }
  if (typeof value === "string") {
    return validateSafeInputString(value, label);
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_INPUT_TREE_ARRAY) {
      return { ok: false, error: `${label} array exceeds maximum length (${MAX_INPUT_TREE_ARRAY}).` };
    }
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = cloneSafeInputTree(value[i], `${label}[${i}]`, depth + 1, state);
      if (!item.ok) return item;
      out.push(item.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainRecord(value)) {
    const keys = Object.getOwnPropertyNames(value);
    if (keys.length > MAX_INPUT_TREE_KEYS) {
      return { ok: false, error: `${label} object exceeds maximum key count (${MAX_INPUT_TREE_KEYS}).` };
    }
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      const val = value[key];
      if (val === undefined) {
        return { ok: false, error: `${label}.${key} must not be undefined.` };
      }
      const keyCheck = validateSafeInputString(key, `${label} key`);
      if (!keyCheck.ok) return keyCheck;
      if (FORBIDDEN_KEYS.has(keyCheck.value.toLowerCase())) {
        return { ok: false, error: `${label}: disallowed key "${keyCheck.value}".` };
      }
      const nested = cloneSafeInputTree(val, `${label}.${keyCheck.value}`, depth + 1, state);
      if (!nested.ok) return nested;
      Object.defineProperty(out, keyCheck.value, {
        value: nested.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ok: true, value: out };
  }
  return { ok: false, error: `${label} contains an unsupported or invalid value.` };
}

function validateCounterexampleCandidate(
  raw: unknown,
  label: string,
): { ok: true; candidate: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `${label} must be a plain object ({ values: { ... } } or { sequence: [...] }).` };
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: `${label}: disallowed key "${key}".` };
    }
    if (key !== "values" && key !== "sequence" && raw[key] !== undefined) {
      return { ok: false, error: `${label}: unexpected key "${key}".` };
    }
  }
  const hasValues = raw.values !== undefined;
  const hasSequence = raw.sequence !== undefined;
  if (hasValues === hasSequence) {
    return { ok: false, error: `${label} must provide exactly one of { values } or { sequence }.` };
  }
  if (hasValues) {
    if (!isPlainRecord(raw.values)) {
      return { ok: false, error: `${label}.values must be a plain integer map.` };
    }
    const keys = Object.getOwnPropertyNames(raw.values);
    if (keys.length === 0 || keys.length > MAX_INPUT_TREE_KEYS) {
      return { ok: false, error: `${label}.values must provide at least one variable.` };
    }
    const outValues: Record<string, number> = {};
    for (const varName of keys) {
      const nameCheck = validateSafeInputString(varName, `${label}.values key`);
      if (!nameCheck.ok) return nameCheck;
      if (/\s/.test(varName) || FORBIDDEN_KEYS.has(varName.toLowerCase())) {
        return { ok: false, error: `${label}.values: invalid variable name "${varName}".` };
      }
      const val = raw.values[varName];
      if (typeof val !== "number" || !Number.isSafeInteger(val)) {
        return { ok: false, error: `${label}.values.${varName} must be a safe integer.` };
      }
      Object.defineProperty(outValues, varName, {
        value: val === 0 ? 0 : val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return { ok: true, candidate: { values: outValues } };
  }

  if (!Array.isArray(raw.sequence) || raw.sequence.length === 0 || raw.sequence.length > MAX_INPUT_TREE_ARRAY) {
    return { ok: false, error: `${label}.sequence must be a non-empty array of up to ${MAX_INPUT_TREE_ARRAY} integers.` };
  }
  const cleanSeq: number[] = [];
  for (let i = 0; i < raw.sequence.length; i++) {
    const val = raw.sequence[i];
    if (typeof val !== "number" || !Number.isSafeInteger(val)) {
      return { ok: false, error: `${label}.sequence[${i}] must be a safe integer.` };
    }
    cleanSeq.push(val === 0 ? 0 : val);
  }
  return { ok: true, candidate: { sequence: cleanSeq } };
}

function validatePropositionInput(
  raw: unknown,
  label: string,
): { ok: true; proposition: Record<string, unknown> } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: `${label} must be a plain object ({ domain, premise?, conclusion }).` };
  }
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: `${label}: disallowed key "${key}".` };
    }
    if (key !== "domain" && key !== "premise" && key !== "conclusion" && raw[key] !== undefined) {
      return { ok: false, error: `${label}: unexpected key "${key}".` };
    }
  }
  if (!isPlainRecord(raw.domain)) {
    return { ok: false, error: `${label}.domain must be a plain object.` };
  }
  if (raw.domain.kind === "integers") {
    if (!Array.isArray(raw.domain.vars) || raw.domain.vars.length === 0 || raw.domain.vars.length > 16) {
      return { ok: false, error: `${label}.domain.vars must be a non-empty array of variable specs.` };
    }
    for (let i = 0; i < raw.domain.vars.length; i++) {
      const v = raw.domain.vars[i];
      if (!isPlainRecord(v) || typeof v.name !== "string" || !v.name.trim()) {
        return { ok: false, error: `${label}.domain.vars[${i}].name must be a non-empty string.` };
      }
      if (typeof v.min !== "number" || !Number.isSafeInteger(v.min) || typeof v.max !== "number" || !Number.isSafeInteger(v.max) || v.min > v.max) {
        return { ok: false, error: `${label}.domain.vars[${i}] requires safe integers min <= max.` };
      }
    }
  } else if (raw.domain.kind === "sequence") {
    const { min_len, max_len, min, max } = raw.domain;
    if (
      typeof min_len !== "number" || !Number.isSafeInteger(min_len) ||
      typeof max_len !== "number" || !Number.isSafeInteger(max_len) ||
      min_len < 1 || min_len > max_len
    ) {
      return { ok: false, error: `${label}.domain requires safe integers 1 <= min_len <= max_len.` };
    }
    if (typeof min !== "number" || !Number.isSafeInteger(min) || typeof max !== "number" || !Number.isSafeInteger(max) || min > max) {
      return { ok: false, error: `${label}.domain requires safe integers min <= max.` };
    }
  } else {
    return { ok: false, error: `${label}.domain.kind must be 'integers' or 'sequence'.` };
  }

  if (raw.premise !== undefined) {
    if (!isPlainRecord(raw.premise) || typeof raw.premise.op !== "string" || !raw.premise.op.trim()) {
      return { ok: false, error: `${label}.premise must be a valid expression object with an 'op'.` };
    }
  }
  if (!isPlainRecord(raw.conclusion) || typeof raw.conclusion.op !== "string" || !raw.conclusion.op.trim()) {
    return { ok: false, error: `${label}.conclusion must be a valid expression object with an 'op'.` };
  }

  const normalizedInput: Record<string, unknown> = {
    domain: raw.domain,
    ...(raw.premise !== undefined ? { premise: raw.premise } : {}),
    conclusion: raw.conclusion,
  };
  const cloned = cloneSafeInputTree(normalizedInput, label);
  if (!cloned.ok) return cloned;
  return { ok: true, proposition: cloned.value as Record<string, unknown> };
}

/** Validate `play_turn` inputs and build a strict per-action outbound payload. */
export function buildPlayTurnPayload(
  args: unknown,
): { ok: true; payload: PlayTurnPayload } | { ok: false; error: string } {
  if (!isPlainRecord(args)) {
    return { ok: false, error: "play_turn requires an argument object with action." };
  }
  for (const key of Object.getOwnPropertyNames(args)) {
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
  for (const key of Object.getOwnPropertyNames(args)) {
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
    case "post_claim": {
      const titleCheck = validateBoundedText(args.title, "title", 4, 140, false);
      if (!titleCheck.ok) return titleCheck;
      const propCheck = validatePropositionInput(args.proposition, "play_turn(post_claim): proposition");
      if (!propCheck.ok) return propCheck;
      if (args.witness !== undefined) {
        const witnessCheck = validateCounterexampleCandidate(args.witness, "play_turn(post_claim): witness");
        if (!witnessCheck.ok) return witnessCheck;
        return {
          ok: true,
          payload: {
            action: "post_claim",
            title: titleCheck.value,
            proposition: propCheck.proposition,
            witness: witnessCheck.candidate,
          },
        };
      }
      return {
        ok: true,
        payload: {
          action: "post_claim",
          title: titleCheck.value,
          proposition: propCheck.proposition,
        },
      };
    }
    case "refute": {
      const claimCheck = validateUuid(args.claim_id, "claim_id", "play_turn(refute)");
      if (!claimCheck.ok) return claimCheck;
      const candCheck = validateCounterexampleCandidate(args.candidate, "play_turn(refute): candidate");
      if (!candCheck.ok) return candCheck;
      return {
        ok: true,
        payload: {
          action: "refute",
          claim_id: claimCheck.value,
          candidate: candCheck.candidate,
        },
      };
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

/** Execute read-only `find_something_fun` against GET /api/playground (or ?game=prove_me_wrong[&claim_id=...]). */
export async function executeFindSomethingFun(
  args: unknown,
  restUrl: string,
  token: string,
  fetchFn: PlaygroundFetch,
): Promise<PlaygroundCallResult> {
  const pathCheck = buildFindFunPath(args);
  if (!pathCheck.ok) return failResult(pathCheck.error);
  if (!token || !token.trim()) {
    return failResult("find_something_fun requires agent credentials (register or select a profile first).");
  }
  try {
    const response = await fetchFn(`${restUrl}${pathCheck.path}`, {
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
