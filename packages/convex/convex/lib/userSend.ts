import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isTeamMember } from "../privacy";
import {
  AGENT_SETUP_CONTINUE_MESSAGE,
  answeredThreadStateFields,
  huddleExcerptNote,
  isCompactionSummaryMessage,
  isHuddleFeedNotice,
  isMachineDeliveredMessage,
  isTestArtifactPath,
  parseTaskCommentMessage,
  parseDecisionAnswer,
  parseSlashCommand,
  parseUserMessage,
  stripMentionContext,
} from "@codecast/shared/contracts";
import { startLead } from "@codecast/shared/contracts/prioritySessionBrief";
import { PIN_TURN_SLACK_MS } from "@codecast/shared/contracts/inboxPlacement";
import { isStickyEligible, stickyPromptContent } from "../../../web/lib/stickyPrompt";
import { commandExpansionName } from "../../../web/lib/conversationProcessor";
import { isFlowPressMessage } from "../../../web/lib/line/flowMessages";
import { isClientCommand } from "../../../web/lib/builtinCommands";
import { countSessionSend } from "./sessionSendDaily";
import { settleBlockedAsk } from "./blockedAsk";

// Human-send detection + the per-day counters behind the "Typed" and "Words"
// chart metrics. A send is a user-role message a person typed as their own
// ask: it clears the noise classifier here (shared with the profile feed) AND
// the sticky filter the prompt header uses, which also drops bare nudges
// ("continue", "ok"), client commands and spawned briefings. Those are what a
// machine queues on a person's behalf, and nothing on the row tells the two
// apart.

const NOISE_PREFIXES = [
  "[Request interrupted",
  "This session is being continued",
  "Your task is to create a detailed summary",
  "Full transcript available at:",
  "Read the output file to retrieve the result:",
  "[Codecast import]",
  // The CLI's injected session-move notice (sessionMoveNotice.ts).
  "[codecast]",
];
const COMMAND_RE = /^(<command-name>|<command-message>|<local-command-stdout>|<local-command-stderr>|Caveat:|\/[a-z][\w-]*)/i;
const SKILL_RE = /Base directory for this skill:\s/;

export function stripMessageTags(s: string): string {
  return s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<task-reminder>[\s\S]*?<\/task-reminder>/g, "")
    .replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "")
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g, "")
    .replace(/<local-command-stderr>[\s\S]*?<\/local-command-stderr>/g, "")
    .replace(/<\/?(?:command-(?:name|message|args)|antml:[a-z_]+)[^>]*>/g, "")
    .replace(/^\s*Caveat:.*$/gm, "")
    .trim();
}

export function isUserMessageNoise(content: string): boolean {
  if (!content) return true;
  const t = content.trim();
  if (!t) return true;
  // Machine-delivered user-role turns — cast send session messages, inter-agent
  // teammate broadcasts (with or without <teammate-message> tags), scheduled-task
  // injections, team-chat anchor wakes. Agent coordination, not something the
  // human typed into this session — drop them from "what I wrote".
  if (isMachineDeliveredMessage(t)) return true;
  // A task comment relayed into the session doing the task. Its words were
  // written on the task, often by an agent posting in the person's name, and
  // the relay only queues them in that person's name.
  if (parseTaskCommentMessage(t)) return true;
  if (COMMAND_RE.test(t)) return true;
  if (SKILL_RE.test(t)) return true;
  if (t.startsWith("{") && t.includes("__cc_poll")) return true;
  if (t.includes("Your task is to create a detailed summary of the conversation so far")) return true;
  const stripped = stripMessageTags(t);
  if (!stripped) return true;
  if (NOISE_PREFIXES.some((p) => stripped.startsWith(p))) return true;
  return false;
}

// A pasted block is in the message but was not typed.
const PASTED_BLOCK_RE = /<pasted_content(?=[\s>])[^>]*>[\s\S]*?<\/pasted_content[^>]*>/g;

// Text the web sends in a person's name when they press a button (attach an
// agent to a huddle, run a change through a flow, continue after a setup
// card). The press is theirs; the words are the product's.
const SETUP_CONTINUE_LINES = new Set(Object.values(AGENT_SETUP_CONTINUE_MESSAGE));
export function isPressedMessage(content: string): boolean {
  return isHuddleFeedNotice(content) || isFlowPressMessage(content) || SETUP_CONTINUE_LINES.has(content.trim());
}

// A skill or prompt command the person typed with an ask after it
// ("/design <ask>"), in the composer's shape or Claude Code's tagged one: its
// arguments are their typing. Null for anything else: a bare command
// ("/clear"), and any command the agent client runs itself, whose arguments
// are a setting and often a press ("/effort high" from the model picker).
function slashCommandAsk(content: string): { name: string; args: string } | null {
  const t = content.trim();
  if (!(t.startsWith("/") || /^<command-(?:name|message)>/.test(t))) return null;
  const command = parseSlashCommand(t);
  return command?.args && !isClientCommand(command.name) ? command : null;
}

// The part of a send its person wrote: the text of a decision answer, the
// note above a huddle excerpt, what they typed above a session's start brief
// (a task's or an orchestrator's), a slash command with its ask, the body of a message typed
// into someone else's session (<user-message from=…>), otherwise the whole
// message.
export function ownText(content: string): string {
  const decision = parseDecisionAnswer(content);
  if (decision?.id) return decision.answer;
  const note = huddleExcerptNote(content);
  if (note !== null) return note;
  const lead = startLead(content);
  if (lead !== null) return lead;
  const command = slashCommandAsk(content);
  if (command) return `/${command.name} ${command.args}`;
  return parseUserMessage(content)?.body.trim() ?? content;
}

const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;

// The words a person typed in a user-role message, or null when the message
// is not a send. A message that is only a paste is a send of zero words.
// A tagged decision answer counts here by its text; whether the person typed
// it or picked an option is on the decision row (decisionOf). A start brief
// (a task's, an orchestrator's) counts by the lead its launcher typed above it, and a slash command by its
// ask; the brief and the command's name are not typing.
export function typedWords(content: string | undefined): number | null {
  if (!content) return null;
  const lead = startLead(content);
  if (lead !== null) return lead ? wordCount(lead.replace(PASTED_BLOCK_RE, "")) : null;
  const command = slashCommandAsk(content);
  if (command) return wordCount(command.args.replace(PASTED_BLOCK_RE, ""));
  if (isUserMessageNoise(content) || isPressedMessage(content)) return null;
  if (parseDecisionAnswer(content)?.id) return wordCount(ownText(content).replace(PASTED_BLOCK_RE, ""));
  const note = huddleExcerptNote(content);
  if (note !== null) return note ? wordCount(note.replace(PASTED_BLOCK_RE, "")) : null;
  if (!isStickyEligible(content)) return null;
  const typed = stickyPromptContent(stripMentionContext(content.replace(PASTED_BLOCK_RE, "")));
  return typed ? wordCount(typed) : 0;
}

const DAY = 24 * 3600000;
const HOUR = 3600000;

export function dayStartUtc(ts: number): number {
  return Math.floor(ts / DAY) * DAY;
}

// `queued` says who put the message in the session's queue, when it came
// through one: a person (the composer, `cast send` from a terminal) or a
// program acting in their name (a spawn brief, an account-switch "continue").
// Unset for a message that arrived only in the transcript: typed at the
// terminal, or handed to the agent as its opening prompt.
type SendMessage = {
  _id?: Id<"messages">;
  role: string;
  content?: string;
  tool_results?: unknown[] | undefined;
  from_user_id?: Id<"users">;
  queued?: "person" | "program";
};
type Send = { user_id: Id<"users">; team_id?: Id<"teams">; words: number };
// Which message a counted send is, for the per-send log (user_sends).
type SendAt = { conversation_id: Id<"conversations">; message_id: Id<"messages">; timestamp: number };

export function queuedBy(pending: { human?: boolean } | null | undefined): SendMessage["queued"] {
  return pending ? (pending.human ? "person" : "program") : undefined;
}

// A loop's wakeup or a scheduled task: Claude Code writes the prompt it fires
// ("/loop <args>", or the prompt itself) as a plain user row tens of ms after a
// system row marking the fire, and nothing on the user row says so. A user row
// right behind such a row is the scheduler's send, never the person's.
const SCHEDULER_FIRE_SUBTYPES = new Set(["scheduled_task_fire", "scheduled_task_prompt"]);
const SCHEDULER_FIRE_WINDOW_MS = 2_000;
export async function sendQueuedBy(
  ctx: { db: any },
  conversationId: Id<"conversations">,
  pending: { human?: boolean } | null | undefined,
  msg: Pick<SendMessage, "role" | "tool_results">,
  timestamp: number,
): Promise<SendMessage["queued"]> {
  const queued = queuedBy(pending);
  if (queued || msg.role !== "user" || (msg.tool_results && msg.tool_results.length > 0)) return queued;
  const fires = await ctx.db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) =>
      q.eq("conversation_id", conversationId).eq("role", "system").gte("timestamp", timestamp - SCHEDULER_FIRE_WINDOW_MS).lte("timestamp", timestamp),
    )
    .take(10);
  return fires.some((m: any) => SCHEDULER_FIRE_SUBTYPES.has(m.subtype)) ? "program" : undefined;
}

// A session a program started: a subagent, a spawned worker, a workflow or
// trigger run, a headless `claude -p`, or a codecast test run that reached a
// real account before the CLI refused them. Its opening prompt and whatever
// lands in its terminal were written by the launcher, so only a message a
// person queued into it is theirs.
export function isProgramLaunched(conversation: Doc<"conversations">): boolean {
  return !!(
    conversation.parent_conversation_id ||
    conversation.is_subagent ||
    conversation.spawned_by_conversation_id ||
    conversation.workflow_run_id ||
    conversation.agent_task_id ||
    conversation.cli_flags?.includes("--print") ||
    isTestArtifactPath(conversation.project_path ?? "")
  );
}

// Decide whether a user-role message is a person's own send, and if so who
// sent it and how many words they typed. `from_user_id` is the queue's sender
// stamp; a message typed at the terminal carries none and belongs to the
// conversation owner. This half reads the message alone; whether the session
// itself was launched by a program is isProgramLaunched, checked separately
// because those links are stamped seconds after the first message arrives.
export function classifyUserSend(conversation: Doc<"conversations">, msg: SendMessage): Omit<Send, "team_id"> | null {
  if (msg.role !== "user" || msg.queued === "program") return null;
  if (msg.tool_results && msg.tool_results.length > 0) return null;
  const words = typedWords(msg.content);
  return words === null ? null : { user_id: msg.from_user_id ?? conversation.user_id, words };
}

// Who started the turn a user-role message opens (conversations.last_turn_origin
// and last_turn_by): a person's own send names that person, a program's send or
// a machine-delivered message (a wake, a session message, a scheduled task) is
// "machine" with nobody. Null for what opens no turn of its own (tool results,
// noise): the stamp keeps its previous value.
export type TurnOpener = { origin: "person"; by: Id<"users"> } | { origin: "machine" };

export function turnOpener(conversation: Doc<"conversations">, msg: SendMessage): TurnOpener | null {
  if (msg.role !== "user" || (msg.tool_results && msg.tool_results.length > 0)) return null;
  const send = classifyUserSend(conversation, msg);
  if (send) return { origin: "person", by: send.user_id };
  if (msg.queued === "program" || isMachineDeliveredMessage(msg.content) || isHarnessFramingOnly(msg.content)) return { origin: "machine" };
  return null;
}

// A user-role row that holds only what the harness wraps around a turn (a
// bare <system-reminder>, a <task-reminder>): nobody typed a word of it. A
// person's image with no text has empty content and stays theirs. A turnless
// row (local command output, its caveat line) is no turn at all, so it never
// names who opened one (isSessionBoundaryMessage, as pinTurnKind reads it).
function isHarnessFramingOnly(content: string | undefined): boolean {
  const t = (content ?? "").trim();
  return t.length > 0 && !stripMessageTags(t) && !isSessionBoundaryMessage(t);
}

// Who a user-role message comes from as far as the pin is concerned, which is
// wider than turnOpener: every user-role message that starts the agent working
// again counts, bare nudges ("yes", "go ahead") and interrupts included.
// "person" when it was typed or pressed by a person; "machine" for a program's
// send, a machine-delivered message, a skill's body, a background job's result
// notice, or codecast's session-move notice (it asks the agent to reorient, so
// it opens a turn). Null for tool results, assistant messages, and what runs
// no agent turn, as the CLI's turn model reads a transcript (cli
// transcriptTurn.ts LOCAL_COMMAND): a slash command's own line (a prompt
// command's turn is its expansion or skill body, which counts), local command
// output, `!` bash mode, the local-command caveat, a compaction's summary and
// prompt, a bare /compact, /clear, /resume or local command typed as text (the
// web model picker's `/model X` among them), and the "[Codecast import]" note,
// which a resume writes into a rebuilt transcript as context and no turn.
const BOUNDARY_PREFIXES = [
  "This session is being continued",
  "Your task is to create a detailed summary",
  "Full transcript available at:",
  "[Codecast import]",
];
const LOCAL_TURNLESS_RE = /^(<command-name>|<command-message>|<local-command-|<bash-input>|<bash-stdout>|<bash-stderr>|Caveat:)/;
const TURNLESS_COMMANDS = new Set(["compact", "clear", "resume", "model", "usage", "cost", "context", "status"]);
export function isSessionBoundaryMessage(t: string): boolean {
  if (LOCAL_TURNLESS_RE.test(t) || isCompactionSummaryMessage(t)) return true;
  const bare = t.match(/^\/([a-z][\w-]*)(\s|$)/);
  if (bare && TURNLESS_COMMANDS.has(bare[1])) return true;
  const text = stripMessageTags(t);
  return BOUNDARY_PREFIXES.some((p) => text.startsWith(p));
}
export function pinTurnKind(msg: SendMessage): "person" | "machine" | null {
  if (msg.role !== "user" || (msg.tool_results && msg.tool_results.length > 0)) return null;
  const t = (msg.content ?? "").trim();
  if (isSessionBoundaryMessage(t)) return null;
  if (msg.queued === "program" || isMachineDeliveredMessage(t) || SKILL_RE.test(t) || isHarnessFramingOnly(t)) return "machine";
  if (NOISE_PREFIXES.some((p) => p !== "[Request interrupted" && stripMessageTags(t).startsWith(p))) return "machine";
  return "person";
}

// A command a person invoked (a skill, a prompt command): Claude Code writes the line of it as tagged text, which
// pinTurnKind reads as turnless, and the expansion after it (a skill's body) as the machine's, so neither stamps
// last_person_turn_at. The invocation itself is the person's word, unless a program sent it (a loop or a scheduler
// fire, a pending row it queued: queued "program") or it sits inside a frame a machine wrote. A command that runs no
// turn (compact, model) counts too: a person typed it at the session, and the app's own model switch and a raw
// cast send arrive as queued "program". So does a `!` bash line typed at the terminal (its <bash-input> row; the
// output row after it is the shell's). The line leads the row, so a frame that carries one never matches.
const COMMAND_LINE_RE = /^(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\s*\/?([\w:.-]+)\s*<\/command-name>/;
const BASH_LINE_RE = /^<bash-input>([\s\S]*?)<\/bash-input>/;
export function isPersonCommand(msg: SendMessage): boolean {
  if (msg.role !== "user" || (msg.tool_results && msg.tool_results.length > 0) || msg.queued === "program") return false;
  const t = (msg.content ?? "").trim();
  return !!COMMAND_LINE_RE.exec(t)?.[1] || !!BASH_LINE_RE.exec(t)?.[1].trim();
}

// The conversation fields a turn changes; empty when it changes none.
// `turnAt` is the newest pinTurnKind message's time: last_turn_at only moves
// forward, so a resync of older messages leaves it alone. The origin and its
// person follow the turn opener alone (turnOpener).
export function turnOpenerPatch(conversation: Doc<"conversations">, opener: TurnOpener | null, turnAt: number | null): Partial<Doc<"conversations">> {
  const patch: Partial<Doc<"conversations">> = {};
  if (turnAt != null && turnAt > (conversation.last_turn_at ?? 0)) patch.last_turn_at = turnAt;
  if (!opener) return patch;
  const by = opener.origin === "person" ? opener.by : undefined;
  if (opener.origin !== conversation.last_turn_origin) patch.last_turn_origin = opener.origin;
  if (String(by ?? "") !== String(conversation.last_turn_by ?? "")) patch.last_turn_by = by;
  return patch;
}

// A person's message (pinTurnKind) written after the pin answers it
// (answeredThreadStateFields), as a codecast send does at enqueue. A message
// typed at the terminal reaches the server only through message sync, so the
// pin comes down here. A person's message older than the pin, or within
// PIN_TURN_SLACK_MS of it (the two clocks drift), may be one the agent
// answered by pinning (a daemon can sync it after the pin), so the pin stays
// on the row. The classifier still reads a pin older than the latest turn as
// no verdict (rowPinPredatesTurn), so a standing pin hides no ask.
export function personTurnAnswersPinPatch(
  conversation: Pick<Doc<"conversations">, "thread_state_at">,
  personTurnAt: number | null,
): ReturnType<typeof answeredThreadStateFields> | Record<string, never> {
  const pinnedAt = conversation.thread_state_at;
  if (personTurnAt == null || pinnedAt == null || personTurnAt <= pinnedAt + PIN_TURN_SLACK_MS) return {};
  return answeredThreadStateFields();
}

/** personTurnAnswersPinPatch, with what the pin told its person settled when it comes down (lib/blockedAsk). */
export async function answerPinByTurn(ctx: { db: any }, conversation: Doc<"conversations">, personTurnAt: number | null): Promise<ReturnType<typeof personTurnAnswersPinPatch>> {
  const patch = personTurnAnswersPinPatch(conversation, personTurnAt);
  if (Object.keys(patch).length > 0) await settleBlockedAsk(ctx, conversation);
  return patch;
}

// last_person_turn_at moves forward to a person's message (pinTurnKind), never
// back: a transcript synced again replays older messages.
export function personTurnStampPatch(
  conversation: Pick<Doc<"conversations">, "last_person_turn_at">,
  personTurnAt: number | null,
): { last_person_turn_at?: number } {
  if (personTurnAt == null || personTurnAt <= (conversation.last_person_turn_at ?? 0)) return {};
  return { last_person_turn_at: personTurnAt };
}

// Who a session's own action speaks for when the session acts through the CLI
// (its brief to a session it spawns): the person whose send started the turn
// it is working on, else the account it runs under. A session on a teammate's
// shared machine runs under that teammate's account, so without this every
// brief it writes for the person typing to it would read as the teammate's.
export function actingPersonOf(conversation: Pick<Doc<"conversations">, "last_turn_origin" | "last_turn_by"> | null | undefined, fallback: Id<"users">): Id<"users"> {
  return conversation?.last_turn_origin === "person" && conversation.last_turn_by ? conversation.last_turn_by : fallback;
}

// Team attribution for the per-day counters (sends here, tokens in
// usageDaily.ts) follows ROUTING: conversations are often created teamless
// and restamped later, so the stored team_id alone under-attributes. Fall back
// to the owner's active team, the same rule routing uses elsewhere.
export async function resolveCounterTeam(
  ctx: { db: any },
  conversation: Doc<"conversations">,
): Promise<Id<"teams"> | undefined> {
  if (conversation.team_id) return conversation.team_id;
  const owner = await ctx.db.get(conversation.user_id);
  const teamId = (owner?.active_team_id ?? owner?.team_id) as Id<"teams"> | undefined;
  // The pointer outlives a lapsed membership; a team the owner left gets no
  // share of their counters.
  return teamId && (await isTeamMember(ctx, conversation.user_id, teamId)) ? teamId : undefined;
}

// Launch links (parent, spawned-by) land up to a minute after a session's
// first message, so the counter waits that long before it reads them.
const LAUNCH_LINK_GRACE_MS = 60_000;

// A slash command's body, which Claude Code writes as its own user turn right
// after the command. The body has no marker of its own: it is recognized by
// following the command (commandExpansionName, the rule the thread folds by).
async function isCommandBody(ctx: { db: any }, conversationId: Id<"conversations">, msg: SendMessage, timestamp: number): Promise<boolean> {
  if (!msg.content || msg.content.trim().length <= 200) return false;
  const recent = await ctx.db
    .query("messages")
    .withIndex("by_conversation_role_timestamp", (q: any) =>
      q.eq("conversation_id", conversationId).eq("role", "user").lte("timestamp", timestamp),
    )
    .order("desc")
    .take(3);
  const prev = recent.find((m: any) => m._id !== msg._id && m.content !== msg.content);
  return !!commandExpansionName(prev, { content: msg.content, timestamp });
}

// A decision answer, as the Prompts page shows it: the question it answered,
// and whether the person picked one of the card's options (a tap, logged but
// not counted as typing) or wrote the answer. The row keeps answer_text only
// when the person wrote it.
export type SendDecision = { question: string; picked: boolean };
async function decisionOf(ctx: { db: any }, content: string | undefined): Promise<SendDecision | undefined> {
  const parsed = parseDecisionAnswer(content);
  if (!parsed?.id) return undefined;
  const rowId = ctx.db.normalizeId("session_decisions", parsed.id);
  const row = rowId ? await ctx.db.get(rowId) : null;
  return { question: (parsed.question ?? row?.question ?? "").slice(0, SEND_TEXT_CAP), picked: !row?.answer_text };
}

export async function scheduleUserSend(
  ctx: { db: any; scheduler: any },
  conversation: Doc<"conversations">,
  msg: SendMessage,
  timestamp: number,
): Promise<boolean> {
  const send = classifyUserSend(conversation, msg);
  if (!send || (await isCommandBody(ctx, conversation._id, msg, timestamp))) return false;
  // A message a person queued counts whatever launched the session, so it
  // needs no wait for the launch links and reaches the feed at once.
  const delay = msg.queued === "person" ? 0 : LAUNCH_LINK_GRACE_MS;
  await ctx.scheduler.runAfter(delay, internal.userSends.record, {
    ...send,
    conversation_id: conversation._id,
    message_id: msg._id,
    by_person: msg.queued === "person",
    timestamp,
  });
  return true;
}

// Count a classified send, unless a program launched its session and no
// person queued the message, and log which message it was (user_sends).
// `logOnly` writes the log row and leaves the counters alone: a backfill of
// the log for history the counters already hold.
export async function recordSendFor(
  ctx: { db: any },
  conversation: Doc<"conversations">,
  send: Omit<Send, "team_id">,
  byPerson: boolean,
  timestamp: number,
  messageId?: Id<"messages">,
  opts: { logOnly?: boolean } = {},
): Promise<boolean> {
  if (!byPerson && isProgramLaunched(conversation)) return false;
  const message = messageId ? await ctx.db.get(messageId) : null;
  const decision = await decisionOf(ctx, message?.content);
  const counted = { ...send, team_id: await resolveCounterTeam(ctx, conversation) };
  if (decision?.picked) counted.words = 0;
  else if (!opts.logOnly) await recordUserSend(ctx, counted, timestamp);
  if (message) await logUserSend(ctx, counted, { conversation_id: conversation._id, message_id: message._id, timestamp }, message, decision);
  return !decision?.picked;
}

// A prompt longer than this is clipped in the log; the session holds the rest.
export const SEND_TEXT_CAP = 8000;

// The prompt as the Prompts page shows it: what the person wrote (ownText),
// tags and mention context out, pasted blocks kept, clipped to SEND_TEXT_CAP.
export function sendText(content: string): { text: string; clipped: boolean } {
  const full = stripMessageTags(stripMentionContext(ownText(content)));
  return { text: full.slice(0, SEND_TEXT_CAP), clipped: full.length > SEND_TEXT_CAP };
}

// One user_sends row per message: a message the insert path sees twice is
// still one send on the Prompts page. Counted into its session's day too
// (lib/sessionSendDaily).
async function logUserSend(ctx: { db: any }, send: Send, at: SendAt, message: Doc<"messages">, decision: SendDecision | undefined): Promise<void> {
  if (!message.content || message.is_encrypted) return;
  const existing = await ctx.db
    .query("user_sends")
    .withIndex("by_message", (q: any) => q.eq("message_id", at.message_id))
    .first();
  if (existing) return;
  await ctx.db.insert("user_sends", {
    user_id: send.user_id,
    team_id: send.team_id,
    words: send.words,
    ...at,
    ...sendText(message.content),
    ...(decision ? { decision } : {}),
  });
  // An option pick is shown, not counted as typing.
  if (!decision?.picked) await countSessionSend(ctx, { user_id: send.user_id, conversation_id: at.conversation_id, timestamp: at.timestamp });
}

export async function maybeRecordUserSend(
  ctx: { db: any },
  conversation: Doc<"conversations">,
  msg: SendMessage,
  timestamp: number,
  opts: { logOnly?: boolean } = {},
): Promise<boolean> {
  const send = classifyUserSend(conversation, msg);
  if (!send || (await isCommandBody(ctx, conversation._id, msg, timestamp))) return false;
  return recordSendFor(ctx, conversation, send, msg.queued === "person", timestamp, msg._id, opts);
}

// Bump the (user, team, UTC day) counter row.
export async function recordUserSend(ctx: { db: any }, send: Send, timestamp: number): Promise<void> {
  const day = dayStartUtc(timestamp);
  const hour = Math.min(23, Math.max(0, Math.floor((timestamp - day) / HOUR)));
  const existing = await ctx.db
    .query("user_send_daily")
    .withIndex("by_user_team_day", (q: any) =>
      q.eq("user_id", send.user_id).eq("team_id", send.team_id).eq("day_start", day),
    )
    .first();
  if (existing) {
    const hours = [...existing.hours];
    const word_hours = [...(existing.word_hours ?? new Array(24).fill(0))];
    hours[hour] = (hours[hour] || 0) + 1;
    word_hours[hour] = (word_hours[hour] || 0) + send.words;
    await ctx.db.patch(existing._id, {
      total: existing.total + 1,
      hours,
      words: (existing.words ?? 0) + send.words,
      word_hours,
      updated_at: Date.now(),
    });
  } else {
    const hours = new Array(24).fill(0);
    const word_hours = new Array(24).fill(0);
    hours[hour] = 1;
    word_hours[hour] = send.words;
    await ctx.db.insert("user_send_daily", {
      user_id: send.user_id,
      team_id: send.team_id,
      day_start: day,
      total: 1,
      hours,
      words: send.words,
      word_hours,
      updated_at: Date.now(),
    });
  }
}

export type SendDayRow = { day_start: number; total: number; hours: number[]; words?: number; word_hours?: number[] };

// Read a user's send counters over a trailing window, optionally scoped to one
// team. Unscoped reads sum every team row (a user's sends can span teams and
// personal work in one day). ≤ a few rows per active day — cheap for a year.
export async function fetchUserSendDays(
  ctx: { db: any },
  userId: Id<"users">,
  teamId: Id<"teams"> | undefined,
  days: number,
): Promise<SendDayRow[]> {
  const cutoff = dayStartUtc(Date.now() - days * DAY);
  if (teamId) {
    return await ctx.db
      .query("user_send_daily")
      .withIndex("by_user_team_day", (q: any) =>
        q.eq("user_id", userId).eq("team_id", teamId).gte("day_start", cutoff),
      )
      .collect();
  }
  const rows: SendDayRow[] = await ctx.db
    .query("user_send_daily")
    .withIndex("by_user_day", (q: any) => q.eq("user_id", userId).gte("day_start", cutoff))
    .collect();
  // Merge team + personal rows that share a day.
  const byDay = new Map<number, SendDayRow & { words: number; word_hours: number[] }>();
  for (const r of rows) {
    const acc = byDay.get(r.day_start) ?? { day_start: r.day_start, total: 0, hours: new Array(24).fill(0), words: 0, word_hours: new Array(24).fill(0) };
    byDay.set(r.day_start, acc);
    acc.total += r.total;
    acc.words += r.words ?? 0;
    for (let h = 0; h < 24; h++) {
      acc.hours[h] += r.hours[h] || 0;
      acc.word_hours[h] += r.word_hours?.[h] || 0;
    }
  }
  return [...byDay.values()];
}
