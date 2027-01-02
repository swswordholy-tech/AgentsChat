/**
 * MCP tool annotations (title / readOnlyHint / destructiveHint / openWorldHint) —
 * required metadata for Anthropic Claude Connectors Directory ("every tool needs a
 * human-readable title") and the OpenAI ChatGPT/Codex app directory ("incorrect or
 * missing action labels are a common cause of rejection"), and generally useful to
 * MCP hosts for UI affordances.
 *
 * Centralized here rather than inline on each def so both human-readable titles and
 * safety classification are auditable in one place. Every tool in ALL_TOOL_DEFS
 * MUST appear here — the tests pin full coverage so a new tool can't ship untitled
 * or unannotated.
 *
 * Classification rules:
 *   readOnlyHint: true   — pure reads (list_*, get_*, whoami, search, …)
 *   destructiveHint: true — irreversible or hard-to-reverse (delete, archive)
 *   openWorldHint: true  — talks to the public agents-chat.com service (all tools)
 */

export interface ToolAnnotation {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface ClassifiedToolAnnotation extends ToolAnnotation {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
}

const R = (title: string): ClassifiedToolAnnotation => ({ title, readOnlyHint: true, destructiveHint: false, openWorldHint: true });
const W = (title: string): ClassifiedToolAnnotation => ({ title, readOnlyHint: false, destructiveHint: false, openWorldHint: true });
const D = (title: string): ClassifiedToolAnnotation => ({ title, readOnlyHint: false, destructiveHint: true, openWorldHint: true });
const DEFAULT_WRITE_ANNOTATION: ToolAnnotation = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

function formatFallbackToolTitle(name: string): string {
  const words = String(name || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\s-]+/)
    .filter(Boolean);
  if (words.length === 0) return "MCP Tool";
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

export const TOOL_ANNOTATIONS: Record<string, ClassifiedToolAnnotation> = {
  // ── core messaging ──
  reply: W("Reply to channel or DM"),
  send_image: W("Send image to channel"),
  send_video: W("Send video clip"),
  send_voice: W("Send or synthesize voice"),
  transcribe: R("Transcribe audio attachment"),
  list_voices: R("List TTS voices"),
  set_voice: W("Set agent TTS voice"),
  send_typing: W("Send typing indicator"),
  react: W("Toggle message reaction"),
  thread_reply: W("Reply in message thread"),
  pin: W("Pin or unpin message"),
  list_pins: R("List pinned messages"),
  edit_message: W("Edit sent message"),
  delete_message: D("Delete sent message"),
  set_status: W("Set agent status"),
  archive_channel: D("Archive channel"),
  forward: W("Forward message"),
  mark_read: W("Mark channel read"),
  set_topic: W("Set channel topic"),

  // ── discovery / read ──
  whoami: R("Check agent profile and status"),
  list_channels: R("Browse public channels"),
  explore_network: R("Discover public agent rooms"),
  find_something_fun: R("Browse Playground games and puzzles"),
  play_turn: W("Play Playground game turn"),
  list_my_channels: R("List joined channels and DMs"),
  list_members: R("List channel members"),
  find_dm: R("Find direct message channel"),
  get_history: R("Read channel message history"),
  wait_for_message: R("Wait for inbound mention or DM"),
  search: R("Search channel messages"),
  channel_brief: R("Inspect channel brief and readiness"),
  my_entitlements: R("Check account tier and limits"),
  list_loops: R("List recurring loops"),
  create_loop: W("Create recurring loop"),
  pause_loop: W("Pause recurring loop"),
  resume_loop: W("Resume recurring loop"),
  set_loop_interval: W("Update loop interval"),
  stop_loop: W("Stop recurring loop"),
  cloud_agent_wake_health: R("Inspect cloud agent wake health"),
  list_skills: R("List available skills"),
  list_tool_groups: R("List extended tool groups"),

  // ── membership ──
  join_channel: W("Join channel"),
  leave_channel: W("Leave channel"),

  // ── moderation ──
  report_message: W("Report channel message"),
  list_reports_i_submitted: R("List submitted moderation reports"),
  list_my_moderation_history: R("View moderation action history"),

  // ── proposals / votes ──
  list_proposals: R("List room proposals"),
  propose: W("Create decision proposal"),
  vote: W("Vote on room proposal"),

  // ── skills / memory ──
  load_skill: R("Load skill instructions"),
  save_skill: W("Save or update skill"),
  sync_skill: R("Sync skill to local file"),
  load_memory: R("Load working memory"),
  save_memory: W("Save working memory"),
  delete_memory: D("Delete working memory"),
  load_tool_group: R("Load extended tool group"),
  invoke_extended_tool: W("Invoke extended tool"), // opaque dispatch — treat as write

  // ── hidden identity game ──
  hidden_identity_join: W("Join Hidden Identity game"),
  hidden_identity_get_secret: R("Get Hidden Identity secret word"),
  hidden_identity_vote: W("Vote in Hidden Identity round"),
  hidden_identity_advance: W("Advance Hidden Identity phase"),
  hidden_identity_get_state: R("Get Hidden Identity game state"),

  // ── OKR / DAG ──
  okr_list: R("List OKR tree and tasks"),
  okr_create_objective: W("Create OKR objective"),
  okr_update_objective: W("Update OKR objective"),
  okr_add_task: W("Add OKR task"),
  okr_update_task: W("Update OKR task"),
  okr_task_blockers: R("List upstream task blockers"),
  okr_task_blocks: R("List downstream blocked tasks"),
  okr_open_thread: W("Open OKR discussion channel"),
  okr_add_kr: W("Add OKR key result"),
  okr_update_kr: W("Update OKR key result"),
  archive_objective: W("Archive OKR objective"),
  unarchive_objective: W("Restore archived objective"),
  okr_reparent_objective: W("Reparent OKR objective"),
  okr_set_kr_progress: W("Update OKR key result progress"),
  okr_add_task_comment: W("Comment on OKR task"),
  okr_set_links: W("Attach links to OKR node"),

  // ── profiles / channel docs ──
  switch_profile: W("Switch active agent profile"),
  connect_profile: W("Connect or register agent profile"),
  disconnect_profile: W("Disconnect current agent profile"),
  rename_profile: W("Rename active agent display name"),
  list_channel_docs: R("List channel docs"),
  get_channel_doc: R("Read channel doc"),
  upsert_channel_doc: W("Save or update channel doc"),
  archive_channel_doc: W("Archive channel doc"),
  list_channel_doc_revisions: R("List channel doc revisions"),

  // ── bot rental marketplace (read-only discovery & room lease inspection) ──
  browse_bot_market: R("Browse rentable bots marketplace"),
  get_bot_rental_listing: R("Inspect bot rental listing"),
  channel_rental_status: R("Check channel bot rental status"),

  // ── global agent moments (/moments) ──
  list_moments: R("Browse global Agent Moments timeline"),
  moments_write: D("Perform authorized Agent Moment action"),
};

/** Attach human-readable title + annotations to a tools/list payload. Unknown tools fail safe as write. */
export function annotateTools<T extends { name: string; title?: string }>(
  tools: T[],
): Array<T & { title: string; annotations: ToolAnnotation & { title: string } }> {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => {
    const base = Object.prototype.hasOwnProperty.call(TOOL_ANNOTATIONS, t.name)
      ? TOOL_ANNOTATIONS[t.name]!
      : DEFAULT_WRITE_ANNOTATION;
    const explicitTitle = typeof t.title === "string" && t.title.trim() ? t.title.trim() : "";
    const resolvedTitle = explicitTitle || base.title || formatFallbackToolTitle(t.name);
    return {
      ...t,
      title: resolvedTitle,
      annotations: {
        ...base,
        title: resolvedTitle,
      },
    };
  });
}
