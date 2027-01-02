// What of a transcript a clean thread needs to draw itself.
//
// A role's conversation reads as a clean chat (web lib/cleanThread): the
// person's messages, what the agent said to them, and the cards that wait on
// them. Triggers, colleagues' messages, tool calls and their output draw
// nothing, and in a role that runs all day they are nearly every row. A window
// of raw rows can therefore hold nothing to draw, and paging raw rows until
// one shows moved megabytes for a handful of lines.
//
// This walks a transcript newest first and keeps the rows the clean thread is
// built from, without the parts it never reads. It never decides what draws:
// buildCleanThread runs over these rows exactly as over the raw ones and must
// answer the same (web lib/cleanThreadRows.test.ts holds the two together), so
// a doubtful row is kept.
import { hasAgentSetupMarker } from "./agentToolSetup";
import { isNoResponseStub } from "./apiErrorBanner";
import { isAutomaticWakeId } from "./automaticWake";
import { castCommandOfInput, normalizeCastCategory } from "./castCommandLine";
import { CLOUD_AGENT_ACTION_SUBTYPE } from "./cloudAgents";
import { DELIVERY_FAILED_SUBTYPE, parseDeliveryFailedNotice } from "./deliveryFailed";
import { isCompactionSummaryMessage, isToolResultCarrier } from "./machineMessages";
import { stripSystemTags } from "./systemTags";
import { isAskTool, isExitPlanTool, isShellTool } from "../render/toolKinds";

type ToolCall = { id: string; name: string; input: string };
type ToolResult = { tool_use_id: string; content: string; is_error?: boolean };
type Attachment = { tool_use_id?: string };

export type TranscriptRow = {
  _id: string;
  role: string;
  timestamp: number;
  content?: string | null;
  subtype?: string;
  client_id?: string;
  tool_calls?: ToolCall[];
  tool_results?: ToolResult[];
  images?: Attachment[];
  files?: Attachment[];
};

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

/** A command a clean thread draws: words or a card for the person (`cast say`, `text`, `decide` but not its reads, `vault request`). */
function speaksToPerson(input: string): boolean {
  const cast = castCommandOfInput(input);
  if (!cast) return false;
  switch (normalizeCastCategory(cast.category)) {
    case "say":
    case "text":
      return true;
    case "decide":
      return cast.subcommand !== "ls" && cast.subcommand !== "show";
    case "vault":
      return cast.subcommand === "request";
    default:
      return false;
  }
}

/** A call that puts something in front of the person: words, a file, or a card to answer. */
export function mayDraw(call: ToolCall, result: { content?: string } | undefined): boolean {
  if (isAskTool(call.name) || isExitPlanTool(call.name) || call.name === "SendUserFile") return true;
  if (hasAgentSetupMarker(result?.content)) return true;
  return isShellTool(call.name) && speaksToPerson(call.input);
}

/** A row only a machine writes, told by its opening alone. */
function openedByMachine(row: TranscriptRow): boolean {
  const t = (row.content ?? "").trimStart();
  return isAutomaticWakeId(row.client_id)
    || t.startsWith("<scheduled-task")
    || /^<session-message\s+from="[^"]+"/.test(t)
    || (t.startsWith("<task-notification>") && !t.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, "").trim());
}

const hasOwnImages = (row: Pick<TranscriptRow, "images">) => !!row.images?.some((i) => !i.tool_use_id);

/** A user row that can open an exchange: not a tool's answer, an empty row, or the summary a compaction leaves. */
export function opensExchange(row: Pick<TranscriptRow, "role" | "content" | "tool_results" | "images">): boolean {
  if (row.role !== "user") return false;
  if (hasOwnImages(row)) return true;
  return !isToolResultCarrier(row) && !!row.content?.trim() && !isCompactionSummaryMessage(row.content);
}

const saysSomething = (row: TranscriptRow) => {
  const words = stripSystemTags(row.content ?? "").trim();
  return !!words && !isNoResponseStub(words);
};

/** Fields of a stored row no clean thread reads. */
function withoutWorkings<T extends TranscriptRow>(row: T): T {
  const { thinking: _t, usage: _u, embedding: _e, tokens_used: _k, source_device_id: _d, source_revision: _r, nav_prompt: _n, ...rest } = row as T & Record<string, unknown>;
  return rest as unknown as T;
}

/** The stored message a reduced row is, or is a part of (`message:part`). */
export const storedRowId = (row: { _id: string }) => row._id.split(":")[0];

/** A row that draws nothing, kept for what it is and not what it says. */
function placeOf<T extends TranscriptRow>(row: T): T {
  const { _id, role, timestamp, subtype } = row;
  const place = { _id: `${_id}:place`, role, timestamp, ...(subtype ? { subtype } : {}) };
  if (role !== "user") return place as T;
  return { ...place, ...(isToolResultCarrier(row) ? { tool_results: [{ tool_use_id: "", content: "" }] } : { content: row.content }) } as T;
}

/**
 * Feed it a transcript's rows newest first; `rows()` is what the clean thread
 * needs of them, oldest first.
 *
 * `atBoundary` is true right after a row that opens an exchange. A walk that
 * stops there leaves whole exchanges on both sides, so pages join with no turn
 * split between them.
 */
export function cleanRowReducer<T extends TranscriptRow>() {
  const newestFirst: T[] = [];
  // Results met before (newer than) the call they answer, until it is met.
  const results = new Map<string, { row: T; result: ToolResult }>();
  let lastWords: T | null = null;
  let wordsAt = 0;
  let exchange: T[] = [];
  // Whether the last opener met (the next newer one) is surely a machine's.
  let beforeMachine = false;
  let drawable = 0;
  let atBoundary = false;
  // What a person's row is read as depends on the row right before it (after a
  // command it may be the command's text, after a question its answer), so that
  // row keeps its place when nothing else of it is kept. The walk's newest row
  // does too: what follows it is on another page.
  let wantsPrevious = true;
  let previous: T | null = null;

  const closeExchange = () => {
    if (previous && !exchange.some((r) => storedRowId(r) === previous!._id)) exchange.unshift(placeOf(previous));
    previous = null;
    newestFirst.push(...exchange.sort((a, b) => b.timestamp - a.timestamp));
    exchange = [];
    lastWords = null;
  };
  // An exchange nobody `say`s anything in shows its latest words, which only
  // its opener settles.
  const keepLastWords = () => {
    if (!lastWords) return;
    const words = lastWords;
    const held = exchange.findIndex((r) => r._id === words._id);
    if (held >= 0) exchange[held] = { ...exchange[held], content: words.content };
    else exchange.splice(wordsAt, 0, { ...withoutWorkings(words), tool_calls: undefined });
  };

  return {
    push(row: T): void {
      atBoundary = false;
      if (wantsPrevious) previous = row;
      wantsPrevious = false;
      if (row.role === "system") {
        if (cleanKeepsSystemRow(row.content ?? undefined, row.subtype)) exchange.push(withoutWorkings(row));
        return;
      }
      if (row.role === "assistant") {
        const calls = (row.tool_calls ?? []).filter((c) => mayDraw(c, results.get(c.id)?.result));
        if (!lastWords && saysSomething(row)) {
          lastWords = row;
          wordsAt = exchange.length;
        }
        if (calls.length) {
          drawable++;
          for (const call of calls) {
            const answer = results.get(call.id);
            if (!answer) continue;
            const { row: carrier, result } = answer;
            const own = (a: Attachment) => a.tool_use_id === call.id;
            exchange.push({
              ...withoutWorkings(carrier),
              _id: calls.length > 1 ? `${carrier._id}:${call.id}` : carrier._id,
              content: undefined,
              tool_results: [result],
              images: carrier.images?.filter(own),
              files: carrier.files?.filter(own),
            });
          }
          exchange.push({ ...withoutWorkings(row), content: undefined, tool_calls: calls });
        }
        for (const c of row.tool_calls ?? []) results.delete(c.id);
        return;
      }
      if (row.role !== "user") return;
      if (isToolResultCarrier(row) && !hasOwnImages(row)) {
        for (const result of row.tool_results ?? []) results.set(result.tool_use_id, { row, result });
        return;
      }
      if (!opensExchange(row)) return;
      const machine = openedByMachine(row);
      if (!machine) {
        keepLastWords();
        drawable++;
      }
      // An exchange a machine opened and nothing came of leaves no row, not
      // even its opener, when another machine's follows. Before anything else
      // it stays: that next row may not open an exchange after all (an
      // interrupt), and rows that land after this walk belong to the newest.
      if (!machine || exchange.length || !beforeMachine) exchange.push(withoutWorkings(row));
      beforeMachine = machine;
      closeExchange();
      wantsPrevious = !machine;
      atBoundary = true;
    },
    get atBoundary() { return atBoundary; },
    /** How many rows here look like ones the thread draws: enough to stop on, never exact. */
    get drawable() { return drawable; },
    /** A result met here is what makes its call worth drawing, and the call is still to come. */
    get awaitsCall() { return [...results.values()].some((r) => hasAgentSetupMarker(r.result.content)); },
    rows(): T[] {
      keepLastWords();
      closeExchange();
      // The walk stopped between these results and their calls. The older page
      // has the calls, and only this one can answer them.
      const unmet = [...results].map(([id, { row, result }]): T => ({
        ...withoutWorkings(row),
        _id: `${row._id}:${id}`,
        content: undefined,
        tool_results: [result],
        images: row.images?.filter((a) => a.tool_use_id === id),
        files: row.files?.filter((a) => a.tool_use_id === id),
      }));
      return [...newestFirst, ...unmet].sort((a, b) => b.timestamp - a.timestamp).reverse();
    },
  };
}
