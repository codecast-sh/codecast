import { useCallback, useMemo } from "react";
import { isUsageLimitDialog } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { usePendingPermissions } from "./useSyncPendingPermissions";
import { openQuestionFromMessages, lastAssistantText, visibleOptions } from "./useDecisionQueue";
import { buildSingleAnswerPayload, buildFreeTextPayload, pollTakesWords } from "../lib/pollPayload";
import { sendToSession } from "../lib/sendToSession";
import { PERMISSION_SKIP_TOOLS } from "../components/PermissionCard";
import type { QueueItem } from "../lib/decisionQueue";
import { useApproveGate } from "../lib/passkeyPresence";
import { useHeldOption } from "../lib/agentTabGuard";
import { NOT_CONFIRMED } from "@codecast/shared/contracts/secrets";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { tActive } from "@codecast/shared/i18n";
import { pickWithWords } from "../lib/decisionAnswer";
import { planCardOptions, planCardRoute } from "../lib/planReview";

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
  const decisionRow = useInboxStore((s) => (item?.source === "decide" && item.decisionId ? s.sessionDecisions[item.decisionId] : undefined));
  // Approving an Ask first read confirms with a passkey first (lib/passkeyPresence).
  const { gated, answer: gatedAnswer } = useApproveGate(decisionRow);
  // A person's act (Run on a run card, approving an Ask first read) is held in
  // a tab an agent drives, here where every surface's answer passes, so no
  // card, key or dock answers it for the person (lib/agentTabGuard).
  const held = useHeldOption(decisionRow);

  // A plan's review card is answered on the plan's page, where its text and notes are: the card offers Open.
  const planId = decisionRow?.plan_review?.plan_id ? String(decisionRow.plan_review.plan_id) : null;
  const router = useRouter();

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
    const plan = planCardOptions(planId, tActive("Open"));
    if (plan) return plan;
    if (item.source === "decide") return item.options.map((o, index) => ({ label: o.label, description: o.description, index }));
    return poll ? visibleOptions(poll.question) : [];
  }, [item, poll, planId]);

  // A usage/billing interstitial is not a decision about the work, and its
  // options commit real money: rendered un-answerable everywhere.
  const isInfraDialog = !!item && item.source !== "decide" && isUsageLimitDialog(options.map((o) => o.label));
  // A terminal dialog (pollTakesWords), a permission card and a usage prompt
  // take only their options, never typed words.
  const isTerminalDialog = (!!poll && !pollTakesWords(poll.question)) || !!item?.isConfirmation;
  const takesWords = !!item && !planId && !isPermissionCard && !isInfraDialog && !isTerminalDialog;

  // A decision's answer hands back its dispatch, so a card that held its
  // buttons can tell a refusal from a write still on its way; NOT_CONFIRMED
  // when its passkey check was cancelled and nothing was sent.
  const answer = useCallback((index: number, words = ""): Promise<unknown> | undefined => {
    if (!item) return;
    const route = planCardRoute(planId);
    if (route) {
      router.push(route);
      return Promise.resolve();
    }
    if (item.source === "decide" && item.decisionId) {
      const id = item.decisionId;
      const why = held(index);
      if (why) {
        toast(why);
        return Promise.resolve(NOT_CONFIRMED);
      }
      return gatedAnswer(index, (presence) => answerDecision(id, { ...pickWithWords(item.options[index], index, words), presence }));
    } else if (poll) {
      sendToSession(item.conversationId, buildSingleAnswerPayload(poll.question, index, poll.toolUseId));
    }
  }, [item, poll, planId, router, answerDecision, gatedAnswer, held]);

  // True when the words went out as the answer, so a surface says "sent" only then.
  const answerFreeText = useCallback((text: string): boolean => {
    const trimmed = text.trim();
    if (!item || !trimmed || !takesWords) return false;
    if (item.source === "decide" && item.decisionId) {
      answerDecision(item.decisionId, { text: trimmed });
    } else {
      // No parsed poll needed: the free-text payload is the decline-then-type
      // form, which the daemon can drive at any AskUserQuestion menu — this is
      // how a buffered question (present in no transcript yet) gets answered.
      sendToSession(item.conversationId, buildFreeTextPayload(trimmed, poll?.toolUseId));
    }
    return true;
  }, [item, poll, answerDecision, takesWords]);

  // "I am not going to answer this." A `cast decide` row resolves as dismissed
  // (the agent is not told); a poll/permission card is marked resolved in the
  // store — it leaves the queue AND the rail's QUESTIONS section together, and
  // returns only if the agent speaks again (the session itself keeps waiting).
  const dismiss = useCallback(() => {
    if (!item) return;
    if (item.source === "decide" && item.decisionId) answerDecision(item.decisionId, { dismiss: true });
    else resolveSessionQuestion(item.conversationId);
  }, [item, answerDecision, resolveSessionQuestion]);

  return { messages, needsMessages, poll, recentText, question, options, permissions, isPermissionCard, isInfraDialog, takesWords, answer, gated, held, answerFreeText, dismiss };
}
