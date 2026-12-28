import { CLOUD_AGENT_ACTION_SUBTYPE } from "@codecast/shared/contracts";
import { agentRunsCast } from "@codecast/shared/contracts/cleanChat";
import { DELIVERY_FAILED_SUBTYPE, parseDeliveryFailedNotice } from "@codecast/shared/contracts/deliveryFailed";
import { sayTextOf } from "../components/castCommand";
import { FOLD_KEPT_USER_KINDS, isCleanVisibleToolCall, isHiddenStubMessage, parseCastCommand, stripSystemTags } from "../components/conversation/classify";
import type { Message, TimelineItem, ToolCall, UserMessageKind } from "../components/conversation/types";

/**
 * One agent row a clean thread draws: what it said, the cards that wait on the
 * person, and whether its name heads it. `fromContent` is true when `text` is the
 * message's own words (with the machine tags taken off for display) and false
 * when it is what the agent said with `cast say`, which is not in the message.
 */
export type CleanRow = { text: string; tools: ToolCall[]; header: boolean; fromContent: boolean };

/**
 * What Read aloud is given for a row: the STORED words of the message, never
 * the row's display text (stripSystemTags keeps the bodies of antml and command
 * tags, which are reasoning and commands). False for a clean row that shows
 * `cast say` words: the person sees other words than the stored message holds,
 * so the action is absent there.
 */
export function readAloudSourceOf(msg: { content?: string }, row: CleanRow | undefined): string | undefined | false {
  return row && !row.fromContent ? false : msg.content;
}

export type CleanThread = {
  rows: Map<string, CleanRow>;
  /** The person's message that opened the newest exchange, while nothing in it has reached them yet. */
  awaitingReplyTo: string | null;
};

// User rows that continue the exchange in progress rather than open one: tool
// results, the expansion of what the person typed, compaction and stubs.
const CONTINUES_EXCHANGE = new Set<UserMessageKind["kind"]>([
  "tool_results_only", "empty", "noise", "continuation", "skill_expansion", "compaction_prompt", "compaction_summary", "poll_response", "bash_output", "interrupt",
]);

/**
 * The agent's side of a clean thread (a standing agent's conversation, or any
 * session whose owner turned clean chat on). The thread is a run of exchanges, each opened by the person
 * (their message, their answer to a decision, a chat mention) or by a machine
 * (a trigger, a colleague's message, a handoff). An exchange shows what the
 * agent said with `cast say` and the cards addressed to the person (a
 * question, a decision, a file); its thinking, its tools and the prose
 * between them are working notes and draw nothing. An exchange the person
 * opened that said nothing shows its latest reply, so a question is never
 * left looking unanswered when the agent forgot to say its answer. A row
 * absent from the map renders nothing.
 */
export function buildCleanThread({ timeline, userKindOf, resultOf }: {
  timeline: TimelineItem[];
  userKindOf: (msgId: string) => UserMessageKind["kind"] | undefined;
  resultOf: (toolUseId: string) => { content?: string } | undefined;
}): CleanThread {
  type Exchange = { opener: string | null; person: boolean; said: boolean; lastText: string | null; members: { msg: Message; says: string[] }[] };
  const exchanges: Exchange[] = [];
  let cur: Exchange | null = null;
  for (const item of timeline) {
    if (item.type !== "message") continue;
    const msg = item.data as Message;
    if (msg.role === "user") {
      const kind = userKindOf(msg._id) ?? "normal";
      if (CONTINUES_EXCHANGE.has(kind)) continue;
      cur = { opener: msg._id, person: FOLD_KEPT_USER_KINDS.has(kind), said: false, lastText: null, members: [] };
      exchanges.push(cur);
      continue;
    }
    if (msg.role !== "assistant" || isHiddenStubMessage(msg)) continue;
    if (!cur) { cur = { opener: null, person: false, said: false, lastText: null, members: [] }; exchanges.push(cur); }
    const says = (msg.tool_calls ?? []).map((tc) => sayTextOf(parseCastCommand(tc))).filter((t): t is string => !!t);
    if (says.length) cur.said = true;
    if (msg.content && stripSystemTags(msg.content).trim()) cur.lastText = msg._id;
    cur.members.push({ msg, says });
  }

  const rows = new Map<string, CleanRow>();
  let awaitingReplyTo: string | null = null;
  for (const ex of exchanges) {
    let header = true;
    for (const { msg, says } of ex.members) {
      let text = says.join("\n\n");
      let fromContent = false;
      if (!ex.said && ex.person && ex.lastText === msg._id) {
        text = stripSystemTags(msg.content ?? "").trim();
        fromContent = true;
      }
      const tools = (msg.tool_calls ?? []).filter((tc) => isCleanVisibleToolCall(tc, resultOf(tc.id)));
      if (!text.trim() && !tools.length) continue;
      rows.set(msg._id, { text, tools, header, fromContent });
      header = false;
    }
    awaitingReplyTo = ex.person && header ? ex.opener : null;
  }
  return { rows, awaitingReplyTo };
}

// System rows that record the agent's own machinery: trigger fires, compaction,
// hook summaries, local commands. A clean thread leaves them to the session view.
const MACHINE_SYSTEM_SUBTYPES = new Set(["scheduled_task_prompt", "scheduled_task_fire", "compact_boundary", "compaction_summary", "stop_hook_summary", "local_command", "away_summary", CLOUD_AGENT_ACTION_SUBTYPE]);

/**
 * Whether a clean thread draws a system row. What explains the agent's
 * silence to the person stays (a usage limit, an error, their own message
 * that never reached it); the machinery and a failed delivery of a machine's
 * prompt (a trigger, a colleague's message) do not.
 */
export function cleanKeepsSystemRow(content: string | undefined, subtype: string | undefined): boolean {
  if (subtype && MACHINE_SYSTEM_SUBTYPES.has(subtype)) return false;
  if (subtype === DELIVERY_FAILED_SUBTYPE) {
    const notice = parseDeliveryFailedNotice(content ?? "");
    return !!notice && !notice.message.trimStart().startsWith("<");
  }
  return true;
}

/** What a fork chip row says about the line it sits on (BranchSelector's origin chip). */
export type MainLine = {
  /** The prompt that sent this line its own way after the fork point. */
  preview?: string;
  /** Set in a clean thread: the rows it draws after the fork point, null while later pages are unloaded. Absent: count every message. */
  drawnSize?: number | null;
};

/**
 * The origin line after each fork point as a clean thread shows it. The raw
 * line keeps working after a fork (triggers, colleagues' messages, tool
 * turns) that a clean thread draws nothing of, so its raw size and its next
 * raw prompt would describe rows the person cannot see. Here the line is
 * named by the person's next message and sized by the rows that draw.
 */
export function cleanMainLines({ timeline, anchors, rows, userKindOf, complete }: {
  timeline: TimelineItem[];
  anchors: Iterable<string>;
  rows: Map<string, CleanRow>;
  userKindOf: (msgId: string) => UserMessageKind | undefined;
  /** Whether the timeline runs to the line's end (no later page unloaded). */
  complete: boolean;
}): Record<string, MainLine> {
  const wanted = new Set(anchors);
  const out: Record<string, MainLine> = {};
  timeline.forEach((item, i) => {
    if (item.type !== "message") return;
    const anchor = (item.data as Message).message_uuid;
    if (!anchor || !wanted.has(anchor)) return;
    let preview: string | undefined;
    let drawn = 0;
    for (const later of timeline.slice(i + 1)) {
      if (later.type !== "message") continue;
      const msg = later.data as Message;
      if (msg.role === "assistant") { if (rows.has(msg._id)) drawn++; continue; }
      if (msg.role === "system") { if (cleanKeepsSystemRow(msg.content, msg.subtype)) drawn++; continue; }
      const kind = userKindOf(msg._id) ?? { kind: "normal" as const };
      if (!FOLD_KEPT_USER_KINDS.has(kind.kind)) continue;
      drawn++;
      preview ??= personWords(kind, msg);
    }
    out[anchor] = { preview, drawnSize: complete ? drawn : null };
  });
  return out;
}

function personWords(kind: UserMessageKind, msg: Message): string | undefined {
  const text = kind.kind === "direct_user" ? kind.body
    : kind.kind === "decision_answer" ? kind.decision.answer
    : kind.kind === "normal" ? stripSystemTags(msg.content ?? "")
    : "";
  return text.trim().split("\n")[0] || undefined;
}

/** Whether the reader sees an ordinary session as a clean chat: its owner does, while its switch (conversations.clean_chat) is on. Anyone else reads the whole transcript, since the switch is not theirs. */
export function sessionCleanChat(session: { clean_chat?: boolean | null; anchor_id?: unknown; standing_role_id?: unknown } | null | undefined, isOwner: boolean): boolean {
  return isOwner && !!session?.clean_chat && !isSeatThread(session);
}

/** Whether a session's own menu offers the clean chat switch: its owner, an agent that can run `cast say`, and not a standing agent's thread, whose switch is on its page. */
export function canSetCleanChat(session: { agent_type?: string | null; session_id?: string | null; anchor_id?: unknown; standing_role_id?: unknown } | null | undefined, isOwner: boolean): boolean {
  return isOwner && !!session?.session_id && !isSeatThread(session) && agentRunsCast(session);
}

const isSeatThread = (session: { anchor_id?: unknown; standing_role_id?: unknown }) => !!session.anchor_id || !!session.standing_role_id;

/** Whether a standing agent's thread reads as a clean chat: its seat's switch (anchors.clean_chat). */
export function cleanChatOf(anchors: Record<string, { conversation_id?: string | null; clean_chat?: boolean }> | undefined, conversationId: string | undefined): boolean {
  if (!anchors || !conversationId) return false;
  for (const a of Object.values(anchors)) if (a?.conversation_id === conversationId) return !!a.clean_chat;
  return false;
}
