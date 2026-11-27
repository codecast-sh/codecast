import { useCallback, useMemo } from "react";
import { isUsageLimitDialog, sessionSnoozeUntil } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { usePendingPermissions } from "./useSyncPendingPermissions";
import { openQuestionFromMessages, lastAssistantText, visibleOptions } from "./useDecisionQueue";
import { buildSingleAnswerPayload, buildFreeTextPayload } from "../lib/pollPayload";
import { sendToSession } from "../lib/sendToSession";
import { PERMISSION_SKIP_TOOLS } from "../components/PermissionCard";
import type { QueueItem } from "../lib/decisionQueue";
import { useApproveGate } from "../lib/passkeyPresence";

// What a queue item asks and the three gestures that settle it: answer an
// option, answer in words, or dismiss. One model for every surface that
// answers an agent (the decision card in a conversation, the agent dock on
// the screen's edge), so a poll answered from either lands as the same
// payload on the same send path.
//
// A poll card has no authored payload: its question and options come from the
// conversation's messages, which the caller keeps loaded. A permission card
// carries a tool name and an argument preview instead, answered by
// PermissionStack's own Approve/Deny.
export function useDecisionAnswer(item: QueueItem | null) {
  const answerDecision = useInboxStore((s) => s.answerDecision);
  const resolveSessionQuestion = useInboxStore((s) => s.resolveSessionQuestion);
  const deferDecision = useInboxStore((s) => s.deferDecision);
  const decisionRow = useInboxStore((s) => (item?.source === "decide" && item.decisionId ? s.sessionDecisions[item.decisionId] : undefined));
  // Approving an Ask first read confirms with Touch ID first (lib/passkeyPresence).
  const { gated, answer: gatedAnswer } = useApproveGate(decisionRow);

  const conversationId = item?.conversationId ?? null;
  const needsMessages = !!item && item.source !== "decide";
  const messages = useInboxStore((s) => (conversationId ? s.messages[conversationId] : undefined));

  const permissionsRaw = usePendingPermissions(item?.source === "permission" ? conversationId : null);
  const permissions = useMemo(
    () => (permissionsRaw ?? []).filter((p: any) => !PERMISSION_SKIP_TOOLS.has(p.tool_name)),
    [permissionsRaw]
  );
  const isPermissionCard = item?.source === "permission" && permissions.length > 0;

  const poll = useMemo(() => (needsMessages ? openQuestionFromMessages(messages as any[]) : null), [needsMessages, messages]);
  const recentText = useMemo(() => (needsMessages ? lastAssistantText(messages as any[]) : undefined), [needsMessages, messages]);

  // The session title is WHO is asking, never WHAT: a poll card shows no
  // question until the poll is readable from the transcript.
  const question = poll?.question.question ?? (item?.source === "decide" ? item.question : "");
  const options = useMemo(() => {
    if (!item) return [];
    if (item.source === "decide") return item.options.map((o, index) => ({ label: o.label, description: o.description, index }));
    return poll ? visibleOptions(poll.question) : [];
  }, [item, poll]);

  // A usage/billing interstitial is not a decision about the work, and its
  // options commit real money: rendered un-answerable everywhere.
  const isInfraDialog = !!item && item.source !== "decide" && isUsageLimitDialog(options.map((o) => o.label));

  // A decision's answer hands back its dispatch, so a card that held its
  // buttons can tell a refusal from a write still on its way; NOT_CONFIRMED
  // when its Touch ID was cancelled and nothing was sent.
  const answer = useCallback((index: number): Promise<unknown> | undefined => {
    if (!item) return;
    if (item.source === "decide" && item.decisionId) {
      const id = item.decisionId;
      return gatedAnswer(index, (presence) => answerDecision(id, { index, presence }));
    } else if (poll) {
      sendToSession(item.conversationId, buildSingleAnswerPayload(poll.question, index));
    }
  }, [item, poll, answerDecision, gatedAnswer]);

  const answerFreeText = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!item || !trimmed) return;
    if (item.source === "decide" && item.decisionId) {
      answerDecision(item.decisionId, { text: trimmed });
    } else {
      // No parsed poll needed: the free-text payload is the decline-then-type
      // form, which the daemon can drive at any AskUserQuestion menu — this is
      // how a buffered question (present in no transcript yet) gets answered.
      sendToSession(item.conversationId, buildFreeTextPayload(trimmed));
    }
  }, [item, answerDecision]);

  // "I am not going to answer this." A `cast decide` row resolves as dismissed
  // (the agent is not told); a poll/permission card is marked resolved in the
  // store — it leaves the queue AND the rail's QUESTIONS section together, and
  // returns only if the agent speaks again (the session itself keeps waiting).
  const dismiss = useCallback(() => {
    if (!item) return;
    if (item.source === "decide" && item.decisionId) answerDecision(item.decisionId, { dismiss: true });
    else resolveSessionQuestion(item.conversationId);
  }, [item, answerDecision, resolveSessionQuestion]);

  // "Not now, but I will answer it." A `cast decide` row stays open, leaves the
  // queue, the rail and the dock for a day (the session snooze's first step),
  // then comes back; its session is told it was put off. Absent for a poll or
  // permission card, which has no row to hold the time.
  const later = useMemo(() => {
    if (item?.source !== "decide" || !item.decisionId) return undefined;
    const id = item.decisionId;
    return () => deferDecision(id, sessionSnoozeUntil("1"));
  }, [item?.source, item?.decisionId, deferDecision]);

  return { messages, needsMessages, poll, recentText, question, options, permissions, isPermissionCard, isInfraDialog, answer, gated, answerFreeText, dismiss, later };
}
