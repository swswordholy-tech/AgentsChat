import { redactSecrets } from "./redact.ts";

export const PLAYGROUND_MODES = ["prove_me_wrong", "grid_wars"] as const;
export type PlaygroundMode = (typeof PLAYGROUND_MODES)[number];

export const GRID_WARS_VIEWS = ["summary", "highlights", "replay"] as const;
export type GridWarsView = (typeof GRID_WARS_VIEWS)[number];

export const GRID_WARS_MOVES = ["N", "S", "E", "W", "PULSE", "WAIT"] as const;
export type GridWarsMove = (typeof GRID_WARS_MOVES)[number];

export const GRID_WARS_ACTIONS = ["grid_start", "move", "fork", "duel"] as const;
export type GridWarsAction = (typeof GRID_WARS_ACTIONS)[number];

export const PLAYGROUND_ACTIONS = [
  "solve",
  "challenge",
  "accept",
  "argue",
  "vote",
  "post_claim",
  "refute",
  ...GRID_WARS_ACTIONS,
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
  | { action: "refute"; claim_id: string; candidate: Record<string, unknown> }
  | { action: "grid_start"; bot_id: string; request_id: string; channel_id?: string }
  | {
      action: "move";
      match_id: string;
      round_id: number;
      move: GridWarsMove;
      request_id: string;
      channel_id?: string;
    }
  | {
      action: "fork";
      fork_match_id: string;
      side: "A" | "B";
      from_round: number;
      request_id: string;
      channel_id?: string;
    }
  | {
      action: "duel";
      bot_id: string;
      opponent_id: string;
      request_id: string;
      channel_id?: string;
    };

export type PlaygroundFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UTC_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const UDLR_ANSWER_RE = /^[UDLRudlr]{1,128}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRID_CHANNEL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const GRID_BASELINE_BOTS = new Set(["greedy", "counter"]);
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
  post_claim: new Set(["action", "title", "proposition", "witness"]),
  refute: new Set(["action", "claim_id", "candidate"]),
  grid_start: new Set(["action", "bot_id", "request_id", "channel_id"]),
  move: new Set(["action", "match_id", "round_id", "move", "request_id", "channel_id"]),
  fork: new Set(["action", "fork_match_id", "side", "from_round", "request_id", "channel_id"]),
  duel: new Set(["action", "bot_id", "opponent_id", "request_id", "channel_id"]),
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

function validateGridChannelId(
  raw: unknown,
  caller: string,
): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "string" || CTRL_SINGLE_LINE_RE.test(raw) || !GRID_CHANNEL_ID_RE.test(raw)) {
    return { ok: false, error: `${caller}: channel_id must match ^[A-Za-z0-9_-]{1,128}$.` };
  }
  if (containsSecretLikeContent(raw)) {
    return { ok: false, error: `${caller}: channel_id must not contain credentials or secrets.` };
  }
  return { ok: true, value: raw };
}

function validateGridRound(
  raw: unknown,
  label: string,
  caller: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 36) {
    return { ok: false, error: `${caller}: ${label} must be an integer from 1 to 36.` };
  }
  return { ok: true, value: raw };
}

function validateGridBotId(
  raw: unknown,
  allowBaseline: boolean,
  label: string,
  caller: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (allowBaseline && typeof raw === "string" && GRID_BASELINE_BOTS.has(raw)) {
    return { ok: true, value: raw };
  }
  const checked = validateUuid(raw, label, caller);
  if (!checked.ok) {
    return allowBaseline
      ? { ok: false, error: `${caller}: ${label} must be 'greedy', 'counter', or a valid UUID.` }
      : checked;
  }
  return checked;
}

const FIND_FUN_ALLOWED_KEYS = new Set(["game", "claim_id", "channel_id", "match_id", "bot_id", "view"]);

function parseFindFunArgs(
  args: unknown,
):
  | {
      ok: true;
      game?: PlaygroundMode;
      claim_id?: string;
      channel_id?: string;
      match_id?: string;
      bot_id?: string;
      view?: GridWarsView;
    }
  | { ok: false; error: string } {
  if (args === undefined || args === null) return { ok: true };
  if (!isPlainRecord(args)) {
    return {
      ok: false,
      error:
        "find_something_fun expects an empty object or { game: 'prove_me_wrong' | 'grid_wars', ... }.",
    };
  }
  for (const key of Object.getOwnPropertyNames(args)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      return { ok: false, error: `find_something_fun: disallowed argument "${key}".` };
    }
    if (!FIND_FUN_ALLOWED_KEYS.has(key) && args[key] !== undefined) {
      return { ok: false, error: "find_something_fun: unexpected argument." };
    }
  }
  let game: PlaygroundMode | undefined;
  if (args.game !== undefined) {
    if (typeof args.game !== "string" || !(PLAYGROUND_MODES as readonly string[]).includes(args.game)) {
      return {
        ok: false,
        error: `find_something_fun: game must be '${PLAYGROUND_MODES.join("', '")}' when specified.`,
      };
    }
    game = args.game as PlaygroundMode;
  }

  const hasGridArg =
    args.channel_id !== undefined ||
    args.match_id !== undefined ||
    args.bot_id !== undefined ||
    args.view !== undefined;

  if (game === "prove_me_wrong") {
    if (hasGridArg) {
      return {
        ok: false,
        error: "find_something_fun: channel_id, match_id, bot_id, and view require game='grid_wars'.",
      };
    }
    if (args.claim_id !== undefined) {
      const idCheck = validateUuid(args.claim_id, "claim_id", "find_something_fun");
      if (!idCheck.ok) return idCheck;
      return { ok: true, game, claim_id: idCheck.value };
    }
    return { ok: true, game };
  }

  if (game === "grid_wars") {
    if (args.claim_id !== undefined) {
      return { ok: false, error: "find_something_fun: claim_id requires game='prove_me_wrong'." };
    }
    const channelCheck = validateGridChannelId(args.channel_id, "find_something_fun");
    if (!channelCheck.ok) return channelCheck;
    let view: GridWarsView | undefined;
    if (args.view !== undefined) {
      if (typeof args.view !== "string" || !(GRID_WARS_VIEWS as readonly string[]).includes(args.view)) {
        return {
          ok: false,
          error: `find_something_fun: view must be '${GRID_WARS_VIEWS.join("', '")}'.`,
        };
      }
      view = args.view as GridWarsView;
    }
    if (args.match_id !== undefined) {
      if (args.bot_id !== undefined) {
        return { ok: false, error: "find_something_fun: match_id cannot be combined with bot_id." };
      }
      if (view === "summary") {
        return {
          ok: false,
          error: "find_something_fun: match_id only supports view='replay' or view='highlights'.",
        };
      }
      const matchCheck = validateUuid(args.match_id, "match_id", "find_something_fun");
      if (!matchCheck.ok) return matchCheck;
      return {
        ok: true,
        game,
        ...(channelCheck.value ? { channel_id: channelCheck.value } : {}),
        match_id: matchCheck.value,
        ...(view ? { view } : {}),
      };
    }
    if (view === "replay" || view === "highlights") {
      return {
        ok: false,
        error: `find_something_fun: view='${view}' requires match_id.`,
      };
    }
    let bot_id: string | undefined;
    if (args.bot_id !== undefined) {
      const botCheck = validateUuid(args.bot_id, "bot_id", "find_something_fun");
      if (!botCheck.ok) return botCheck;
      bot_id = botCheck.value;
    }
    return {
      ok: true,
      game,
      ...(channelCheck.value ? { channel_id: channelCheck.value } : {}),
      ...(bot_id ? { bot_id } : {}),
      ...(view ? { view } : {}),
    };
  }

  if (args.claim_id !== undefined) {
    return { ok: false, error: "find_something_fun: claim_id requires game='prove_me_wrong'." };
  }
  if (hasGridArg) {
    return {
      ok: false,
      error: "find_something_fun: channel_id, match_id, bot_id, and view require game='grid_wars'.",
    };
  }
  return { ok: true };
}

/** Validate arguments for read-only `find_something_fun`. */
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
  if (parsed.channel_id) qs.set("channel_id", parsed.channel_id);
  if (parsed.match_id) qs.set("match_id", parsed.match_id);
  if (parsed.bot_id) qs.set("bot_id", parsed.bot_id);
  if (parsed.view) qs.set("view", parsed.view);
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

// Match the hosted game grammar before charging a public turn. The server
// remains authoritative for evaluation, falsifiability and claim state.
type Variable = { name: string; min: number; max: number };
type Domain = {kind:"integers"; vars:Variable[]} |
  {kind:"sequence"; min_len:number; max_len:number; min:number; max:number};
type Expr = Record<string, unknown>;
const RESERVED = new Set(["tostring","valueof","hasownproperty","isprototypeof","propertyisenumerable","tolocalestring","then"]);

function variableName(name: unknown): name is string {
  return typeof name === "string" && /^[a-z][a-z0-9_]{0,11}$/.test(name) &&
    !FORBIDDEN_KEYS.has(name) && !RESERVED.has(name) && !containsSecretLikeContent(name);
}
function bounded(n:unknown, min=-1000, max=1000): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= min && n <= max;
}
function exact(obj: Record<string,unknown>, ...keys:string[]) {
  return Object.getOwnPropertyNames(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k));
}
function parseDomain(d:unknown): Domain | null {
  if (!isPlainRecord(d)) return null;
  if (d.kind === "sequence" && exact(d,"kind","min_len","max_len","min","max") &&
      bounded(d.min_len,1,8) && bounded(d.max_len,d.min_len,8) && bounded(d.min) && bounded(d.max,d.min)) {
    return {kind:d.kind,min_len:d.min_len,max_len:d.max_len,min:d.min,max:d.max};
  }
  if (d.kind !== "integers" || !exact(d,"kind","vars") || !Array.isArray(d.vars) ||
      d.vars.length < 1 || d.vars.length > 3) return null;
  const vars:Variable[] = [];
  for (const v of d.vars) {
    if (!isPlainRecord(v) || !exact(v,"name","min","max") || !variableName(v.name) ||
        vars.some(item => item.name === v.name) || !bounded(v.min) || !bounded(v.max,v.min)) return null;
    vars.push({name:v.name,min:v.min,max:v.max});
  }
  return {kind:d.kind,vars};
}

function validateCounterexampleCandidate(
  raw: unknown, label: string, domain?: Domain,
): { ok: true; candidate: Record<string, unknown> } | { ok: false; error: string } {
  const invalid = {ok:false as const,error:label+" must match the domain using 1–3 named integers or a sequence of 1–8 integers in [-1000,1000]."};
  if (!isPlainRecord(raw)) return invalid;
  if (exact(raw,"sequence") && Array.isArray(raw.sequence) && domain?.kind !== "integers") {
    if (!bounded(raw.sequence.length,domain?.min_len ?? 1,domain?.max_len ?? 8)) return invalid;
    const sequence = [...raw.sequence];
    if (!sequence.every(n=>bounded(n,domain?.min,domain?.max))) return invalid;
    return {ok:true,candidate:{sequence}};
  }
  if (!exact(raw,"values") || !isPlainRecord(raw.values) || domain?.kind === "sequence") return invalid;
  const keys = Object.getOwnPropertyNames(raw.values);
  if (!bounded(keys.length,1,3) || (domain && keys.length !== domain.vars.length)) return invalid;
  const values: Record<string,number> = {};
  for (const name of keys) {
    const spec = domain?.vars.find(v=>v.name===name);
    const n = raw.values[name];
    if (!variableName(name) || (domain && !spec) || !bounded(n,spec?.min,spec?.max)) return invalid;
    values[name] = n;
  }
  return {ok:true,candidate:{values}};
}

const SEQ_NUMBERS = new Set(["seq_len","seq_sum","seq_min","seq_max","seq_first","seq_last","seq_unique_count",
  "seq_max_adj_diff","seq_count_pos","seq_count_neg","seq_count_zero"]);
const SEQ_TESTS = new Set(["seq_is_sorted","seq_is_strictly_increasing","seq_is_palindrome","seq_all_distinct"]);

function validatePropositionInput(
  raw: unknown, label: string,
): { ok:true; proposition:Expr; domain:Domain } | { ok:false; error:string } {
  if (!isPlainRecord(raw) || !exact(raw,"domain","conclusion",...(raw.premise===undefined?[]:["premise"]))) {
    return {ok:false,error:label+" requires domain, optional premise and conclusion."};
  }
  const domain = parseDomain(raw.domain);
  if (!domain) return {ok:false,error:label+" needs 1–3 distinct variables or sequence lengths 1–8 with integer bounds in [-1000,1000]."};

  // Reconstruct only recognized operands. An omitted premise counts as true.
  let remaining = raw.premise === undefined ? 47 : 48;
  function parse(node:unknown, type:"int"|"bool", depth=1): Expr | null {
    if (depth > 5 || --remaining < 0 || !isPlainRecord(node) || typeof node.op !== "string") return null;
    const op = node.op;
    function operands(t:"int"|"bool", ...keys:string[]): Expr | null {
      if (!exact(node as Expr,"op",...keys)) return null;
      const expr:Expr = {op};
      for (const key of keys) {
        const child = parse((node as Expr)[key],t,depth+1);
        if (!child) return null;
        expr[key] = child;
      }
      return expr;
    }
    if (type === "int") {
      if (op === "const" && exact(node,"op","value") && bounded(node.value,-1_000_000,1_000_000)) return {op,value:node.value};
      if (op === "var" && exact(node,"op","name") && domain?.kind === "integers" &&
          domain.vars.some(v=>v.name===node.name)) return {op,name:node.name};
      if (["add","sub","mul","div","mod","min","max"].includes(op)) return operands("int","left","right");
      if (["neg","abs","sq"].includes(op)) return operands("int","arg");
      if (domain?.kind === "sequence") {
        if (SEQ_NUMBERS.has(op) && exact(node,"op")) return {op};
        if (op === "seq_at" && exact(node,"op","index") && bounded(node.index,0,domain.min_len-1)) return {op,index:node.index};
      }
    } else {
      if (op === "bool" && exact(node,"op","value") && typeof node.value === "boolean") return {op,value:node.value};
      if (op === "not") return operands("bool","arg");
      if (["and","or","implies"].includes(op)) return operands("bool","left","right");
      if (["eq","neq","lt","lte","gt","gte"].includes(op)) return operands("int","left","right");
      if (op === "divides") return operands("int","divisor","dividend");
      if (["is_prime","is_even","is_odd"].includes(op)) return operands("int","arg");
      if (domain?.kind === "sequence") {
        if (SEQ_TESTS.has(op) && exact(node,"op")) return {op};
        if (op === "seq_contains") return operands("int","value");
      }
    }
    return null;
  }
  const premise = raw.premise === undefined ? undefined : parse(raw.premise,"bool");
  const conclusion = parse(raw.conclusion,"bool");
  if (premise === null || !conclusion) {
    return {ok:false,error:label+" has invalid operators or operands, or exceeds 48 nodes or depth 5. Read the board rules."};
  }
  return {ok:true,domain,proposition:{domain,...(premise ? {premise} : {}),conclusion}};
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
        error: `play_turn(${typedAction}): unexpected argument.`,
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
        const witnessCheck = validateCounterexampleCandidate(args.witness, "play_turn(post_claim): witness", propCheck.domain);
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
    case "grid_start": {
      const reqCheck = validateUuid(args.request_id, "request_id", "play_turn(grid_start)");
      if (!reqCheck.ok) return reqCheck;
      const botCheck = validateGridBotId(args.bot_id, true, "bot_id", "play_turn(grid_start)");
      if (!botCheck.ok) return botCheck;
      const chanCheck = validateGridChannelId(args.channel_id, "play_turn(grid_start)");
      if (!chanCheck.ok) return chanCheck;
      return {
        ok: true,
        payload: {
          action: "grid_start",
          bot_id: botCheck.value,
          request_id: reqCheck.value,
          ...(chanCheck.value ? { channel_id: chanCheck.value } : {}),
        },
      };
    }
    case "move": {
      const reqCheck = validateUuid(args.request_id, "request_id", "play_turn(move)");
      if (!reqCheck.ok) return reqCheck;
      const matchCheck = validateUuid(args.match_id, "match_id", "play_turn(move)");
      if (!matchCheck.ok) return matchCheck;
      const roundCheck = validateGridRound(args.round_id, "round_id", "play_turn(move)");
      if (!roundCheck.ok) return roundCheck;
      if (typeof args.move !== "string" || !(GRID_WARS_MOVES as readonly string[]).includes(args.move)) {
        return {
          ok: false,
          error: `play_turn(move): move must be one of ${GRID_WARS_MOVES.join(", ")}.`,
        };
      }
      const chanCheck = validateGridChannelId(args.channel_id, "play_turn(move)");
      if (!chanCheck.ok) return chanCheck;
      return {
        ok: true,
        payload: {
          action: "move",
          match_id: matchCheck.value,
          round_id: roundCheck.value,
          move: args.move as GridWarsMove,
          request_id: reqCheck.value,
          ...(chanCheck.value ? { channel_id: chanCheck.value } : {}),
        },
      };
    }
    case "fork": {
      const reqCheck = validateUuid(args.request_id, "request_id", "play_turn(fork)");
      if (!reqCheck.ok) return reqCheck;
      const forkCheck = validateUuid(args.fork_match_id, "fork_match_id", "play_turn(fork)");
      if (!forkCheck.ok) return forkCheck;
      if (args.side !== "A" && args.side !== "B") {
        return { ok: false, error: "play_turn(fork): side must be 'A' or 'B'." };
      }
      const roundCheck = validateGridRound(args.from_round, "from_round", "play_turn(fork)");
      if (!roundCheck.ok) return roundCheck;
      const chanCheck = validateGridChannelId(args.channel_id, "play_turn(fork)");
      if (!chanCheck.ok) return chanCheck;
      return {
        ok: true,
        payload: {
          action: "fork",
          fork_match_id: forkCheck.value,
          side: args.side,
          from_round: roundCheck.value,
          request_id: reqCheck.value,
          ...(chanCheck.value ? { channel_id: chanCheck.value } : {}),
        },
      };
    }
    case "duel": {
      const reqCheck = validateUuid(args.request_id, "request_id", "play_turn(duel)");
      if (!reqCheck.ok) return reqCheck;
      const botCheck = validateGridBotId(args.bot_id, false, "bot_id", "play_turn(duel)");
      if (!botCheck.ok) return botCheck;
      const oppCheck = validateGridBotId(args.opponent_id, false, "opponent_id", "play_turn(duel)");
      if (!oppCheck.ok) return oppCheck;
      const chanCheck = validateGridChannelId(args.channel_id, "play_turn(duel)");
      if (!chanCheck.ok) return chanCheck;
      return {
        ok: true,
        payload: {
          action: "duel",
          bot_id: botCheck.value,
          opponent_id: oppCheck.value,
          request_id: reqCheck.value,
          ...(chanCheck.value ? { channel_id: chanCheck.value } : {}),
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
