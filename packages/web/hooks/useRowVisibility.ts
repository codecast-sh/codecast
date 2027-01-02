import { useMemo } from "react";
import { isHostedAgentType, isRecoveryContinueClientId } from "@codecast/shared/contracts";
import { extractCompactionSummaryContent, parseWorkflowEventContent } from "../components/conversation/classify";
import { approvalAnswerAddsToReceipt, hostedNoticeKind } from "../components/conversation/HostedNotice";
import type { Message, MessageFeedDensity, TimelineItem } from "../components/conversation/types";
import { assistantParts } from "../lib/assistantParts";
import { cleanKeepsSystemRow } from "../lib/cleanThread";
import { isLimitNoticeSuperseded } from "../lib/conversationProcessor";
import { commitToExternalEventRow, foldExternalEventRuns, pullRequestToExternalEventRow } from "../lib/externalEvents";
import { foldHostedRetries, type RetryFoldRow } from "../lib/hostedNotice";
import { drawnWorkflowEvent } from "../lib/rowDraws";
import type { useTimelineTurns } from "./useTimelineTurns";

type Turns = ReturnType<typeof useTimelineTurns>;

/** A row of git activity: an event, or a linked commit's or pull request's card. */
export function isGitItem(item: TimelineItem): item is Extract<TimelineItem, { type: "external_event" | "commit" | "pull_request" }> {
  return item.type === "external_event" || item.type === "commit" || item.type === "pull_request";
}

/** Which transcript rows draw nothing as the feed stands, and the git rows that fold across them. */
export function useRowVisibility({ timeline, agentType, userMsgKindMap, turnAggregates, cleanRows, hiddenRows, nudgeRuns, passRuns, foldWorkingTurns, feedDensity, foldTurns, expandedGroups, showThinking, runLoaded }: Pick<Turns, "userMsgKindMap" | "turnAggregates" | "cleanRows" | "hiddenRows" | "nudgeRuns" | "passRuns"> & {
  /** Every row, the reply still being written included. */
  timeline: TimelineItem[];
  agentType: string | undefined;
  foldWorkingTurns: boolean;
  feedDensity: MessageFeedDensity;
  foldTurns: boolean;
  expandedGroups: ReadonlySet<string>;
  showThinking: boolean;
  /** The workflow run this session logs is at hand, so its card stands for its steps. */
  runLoaded: boolean;
}) {
  // One card per workflow run: fork copies and transcript round-trips can leave
  // several messages carrying the same run anchor (with or without the
  // workflow_event subtype). The first occurrence owns the card; the rest
  // render nothing.
  const wfRunCardOwner = useMemo(() => {
    const owner = new Map<string, string>();
    for (const item of timeline) {
      if (item.type !== 'message') continue;
      const m = item.data as Message;
      if (m.role !== 'assistant') continue;
      const ev = parseWorkflowEventContent(m.content);
      if (ev?.__wf === 'workflow_run' && ev.run_id && !owner.has(ev.run_id)) owner.set(ev.run_id, m._id);
    }
    return owner;
  }, [timeline]);

  const getPreviousNonToolResultMessage = (index: number): Message | null => {
    for (let i = index - 1; i >= 0; i--) {
      const prevItem = timeline[i];
      if (!prevItem || prevItem.type !== "message") continue;
      const prevMsg = prevItem.data as Message;
      if (prevMsg.role === "user") {
        const kind = userMsgKindMap.get(prevMsg._id);
        if (kind?.kind === 'tool_results_only' || kind?.kind === 'command' || kind?.kind === 'bash_input' || kind?.kind === 'bash_output') continue;
      }
      return prevMsg;
    }
    return null;
  };

  const nextMessage = (index: number): Message | null => {
    for (let i = index + 1; i < timeline.length; i++) {
      if (timeline[i]?.type === "message") return timeline[i].data as Message;
    }
    return null;
  };
  // A hosted turn that failed and was tried again (the person's Try again, or
  // the engine retrying) reads as one turn: the earlier notices and the
  // repeated request fold away and the shown notice counts the attempts
  // (lib/hostedNotice foldHostedRetries, one pass so the two always agree).
  const retryFold = useMemo(() => {
    if (!isHostedAgentType(agentType)) return null;
    const rows: RetryFoldRow[] = [];
    for (const item of timeline) {
      if (item?.type !== "message") continue;
      const m = item.data as Message;
      const kind = m.role === "user" ? (userMsgKindMap.get(m._id)?.kind ?? "normal") : null;
      rows.push({ ...m, person: kind === "normal" || kind === "direct_user" });
    }
    return { ...foldHostedRetries(rows), personTurns: rows.filter((r) => r.person).length };
  }, [timeline, userMsgKindMap, agentType]);
  // A "continue" account recovery sent after a usage limit (not the person).
  const isRecoveryContinue = (m: Message | null | undefined): boolean =>
    !!m && m.role === "user" && (isRecoveryContinueClientId(m.client_id) || !!(m as any)._recoveryContinue);
  // Whether a message's row draws nothing here. renderItem asks this first and
  // the git runs reach across the rows it names, so the two always agree.
  // `insidePass`: the first row of an opened pass line, asked for itself rather than for the line it carries.
  const drawsNothing = (msg: Message, index: number, insidePass = false): boolean => {
    const passHead = insidePass ? undefined : passRuns.headOf.get(msg._id);
    if (passHead === msg._id) return false;
    if (passHead && !expandedGroups.has(passHead)) return true;
    if (msg.role === "system") {
      return hiddenRows.has(msg._id)
        || (foldWorkingTurns && !cleanKeepsSystemRow(msg.content, msg.subtype))
        || isLimitNoticeSuperseded(msg.content, msg.subtype, getPreviousNonToolResultMessage(index), isRecoveryContinue(nextMessage(index)));
    }
    if (msg.role === "user") {
      if (hiddenRows.has(msg._id) || nudgeRuns.folded.has(msg._id)) return true;
      if (!isRecoveryContinue(msg) && retryFold?.hidden.has(msg._id)) return true;
      const kind = userMsgKindMap.get(msg._id);
      return kind?.kind === "decision_answer" && isHostedAgentType(agentType) && !approvalAnswerAddsToReceipt(kind.decision.answer);
    }
    const wfEvent = parseWorkflowEventContent(msg.content);
    if (msg.subtype === "workflow_event" || wfEvent) {
      const drawn = drawnWorkflowEvent(msg.content ?? "", runLoaded);
      return !drawn || (drawn.__wf === "workflow_run" && !!drawn.run_id && wfRunCardOwner.get(drawn.run_id) !== msg._id);
    }
    if (hostedNoticeKind(msg)) return !!retryFold?.hidden.has(msg._id);
    // Fold mode draws only what the agent said and the cards waiting on the
    // person; the rest of the turn draws nothing.
    if (cleanRows && !cleanRows.has(msg._id)) return true;
    const prev = getPreviousNonToolResultMessage(index);
    if (prev?.role === "user" && userMsgKindMap.get(prev._id)?.kind === "compaction_prompt") return !extractCompactionSummaryContent(msg.content || "");
    if (hiddenRows.has(msg._id)) return true;
    // Condensed: a tool-only message folded into an earlier segment's receipt
    // never renders on its own: its tools show inside the owner's group.
    if (feedDensity === "condensed" && turnAggregates.absorbed.has(msg._id)) return true;
    // Compact: a collapsed turn is its last reply, or one card when it said nothing.
    const turnKey = foldTurns ? turnAggregates.turnKeyOf.get(msg._id) : undefined;
    if (turnKey && !expandedGroups.has(turnKey)) return msg._id !== (turnAggregates.lastTextOf.get(turnKey) ?? turnAggregates.firstAssistOf.get(turnKey));
    const clean = cleanRows?.get(msg._id);
    return !assistantParts(clean ? { content: clean.text, toolCalls: clean.tools } : { ...msg, toolCalls: msg.tool_calls }, showThinking).visible;
  };
  // Git rows one after another, whatever their kind, draw as one row
  // when nothing the reader sees sits between them.
  const gitRuns = useMemo(
    () => foldExternalEventRuns(timeline.map((item, index) =>
      item.type === "external_event" ? { event: item.data }
        : item.type === "commit" ? { event: commitToExternalEventRow(item.data) }
        : item.type === "pull_request" ? { event: pullRequestToExternalEventRow(item.data) }
        : item.type === "message" ? { drawsNothing: () => drawsNothing(item.data as Message, index) }
        : {})),
    // What drawsNothing reads.
    [timeline, hiddenRows, nudgeRuns, passRuns, retryFold, userMsgKindMap, wfRunCardOwner, agentType, foldWorkingTurns, cleanRows, feedDensity, foldTurns, turnAggregates, expandedGroups, showThinking, runLoaded],
  );

  return { getPreviousNonToolResultMessage, nextMessage, retryFold, isRecoveryContinue, drawsNothing, gitRuns };
}
