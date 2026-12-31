import { CLOUD_AGENT_ACTION_SUBTYPE, isHostedAgentType } from "@codecast/shared/contracts";
import { parseTaskNotification, parseTeammateMessages } from "../components/conversation/classify";
import { isTeammateFramingOnly } from "../components/sessionMessage";
import type { Message, UserMessageKind } from "../components/conversation/types";
import { stripAnsiCodes } from "./ansi";
import { compactionProgressMessage } from "./compactionProgress";
import { isHiddenSystemNotice } from "./conversationProcessor";

// Whether a transcript row has anything to draw. The blocks draw by these and
// the runs that fold across empty rows ask them, so the two always agree.

/** Subtypes SystemBlock draws a card of their own for, whatever the content is made of. */
const SYSTEM_CARDS: ReadonlySet<string> = new Set([
  CLOUD_AGENT_ACTION_SUBTYPE, "scheduled_task_prompt", "scheduled_task_fire", "compaction_summary", "plan", "pull_request", "commit", "stop_hook_summary", "local_command", "away_summary",
]);

/** The words of a plain status line. */
export function systemNoticeText(content: string): string {
  return stripAnsiCodes(content.replace(/<[^>]+>/g, "")).trim();
}

export function systemRowDraws(content: string, subtype?: string): boolean {
  if (isHiddenSystemNotice(content, subtype)) return false;
  if (subtype === "compact_boundary" || (!!content && SYSTEM_CARDS.has(subtype ?? ""))) return true;
  return !!systemNoticeText(content) || !!compactionProgressMessage(content);
}

/**
 * The workflow event a row draws, or null when it draws none. The run's own
 * card already shows its steps, so once the run is at hand their events stay out.
 */
export function drawnWorkflowEvent(content: string, runLoaded: boolean): Record<string, any> | null {
  let event: Record<string, any> | null;
  try { event = JSON.parse(content); } catch { return null; }
  switch (event?.__wf) {
    case "started": case "workflow_run": case "gate": return event;
    case "node_start": case "node_done": case "node_failed": return runLoaded ? null : event;
    default: return null;
  }
}

/** A teammate row's parts without the harness's framing ("Another Claude session
 *  sent a message:" and its disclaimer), which is instruction to the agent. */
export function drawnTeammateParts(content: string) {
  return parseTeammateMessages(content).filter((part) => part.type === "teammate" || (!!part.content.trim() && !isTeammateFramingOnly(part.content.trim())));
}

/** For a user row whose kind draws at all (useTimelineTurns names those that never do). */
export function userRowDraws(msg: Message, kind: UserMessageKind, agentType: string | undefined): boolean {
  switch (kind.kind) {
    // A hosted conversation's stop is told by its own notice (HostedStatusLine);
    // "user interrupted" says nothing to someone who only stopped typing.
    case "interrupt": return kind.tone === "amber" || !isHostedAgentType(agentType);
    case "task_notification": return !!parseTaskNotification(msg.content ?? "");
    case "teammate_events": return drawnTeammateParts(msg.content ?? "").length > 0;
    case "direct_user": case "decision_answer": case "screen_recording": case "normal":
      return !!msg.content?.trim() || !!msg.images?.some((img) => !img.tool_use_id);
    default: return true;
  }
}
