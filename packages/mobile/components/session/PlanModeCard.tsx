// An agent's plan in the transcript. Waiting on the person, it shows the plan's
// text (clipped, quotable block by block) and three answers; answered, it folds
// to one line that opens to the text again. Entering plan mode stays a quiet row.
// The rules (which key answers what, the payload, when the card is live) are the
// web's (web/lib/planReview); the answer rides the outbox as the ask card's does.
// Notes on the plan stay in the batch until the answer is known to have gone: a
// refused one offers Try again, a cancelled one opens the card again, and a plan
// that moved on hands them to the tray.
import { useContext, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import * as Haptics from 'expo-haptics';
import { retryPendingSend, useInboxStore } from '@codecast/web/store/inboxStore';
import { peekReviewBatch } from '@codecast/web/lib/reviewActions';
import {
  PLAN_CHOICE, isEnterPlanTool, isExitPlanTool, planAnswerOf, planAnswerPayload, planAnswerRow, planAnswerWent, planCanRequestChanges,
  planHasText, planHeld, planNotesFate, planNotesKey, planOfInput, planOutcome, planPlace, planResultCarries, planSendState, planTitle, planWaiting, type PlanAnswer, type PlanSent,
} from '@codecast/web/lib/planReview';
import { noteCallSent, useRefusedAfterSend } from '@codecast/web/lib/lateRefusals';
import { LiveTailContext } from '@codecast/web/lib/conversationBlockContexts';
import { Text as RNText } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { showActionSheet } from '@/lib/popups';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { CollapsibleBody } from '@/components/CollapsibleBody';
import { MessageLongPressContext, type MessageLongPress } from '@/components/MessageLongPress';
import { CommentAnchorContext } from '@/components/comments/CommentBubble';
import { unitCommentItem } from '@/components/comments/messageComments';

type ToolCall = { id: string; name: string; input: string };
type ToolResult = { content: string; is_error?: boolean };

// What was answered from each card, by session and tool-call id (a fork copies its
// parent's ids): the card stays folded across re-renders and remounts before the
// transcript echoes the answer. The saved queue says the same after a relaunch
// (planAnswerRow), so this is only the bridge between the queue dropping the
// answer and the transcript showing it.
const _planSent = new Map<string, PlanSent>();

const READ_TEXT = { fontSize: 15, lineHeight: 23 };

export function PlanModeCard({ tool, result, conversationId, messageId, noteBatchId, canAnswer }: {
  tool: ToolCall;
  result?: ToolResult;
  conversationId?: string;
  messageId: string;
  /** Where notes on this message's text are batched, when this person can write to the session. */
  noteBatchId?: string;
  canAnswer: boolean;
}) {
  const Theme = useTheme();
  const sentKey = `${conversationId}:${tool.id}`;
  const [remembered, setRemembered] = useState<PlanSent | undefined>(() => _planSent.get(sentKey));
  const [open, setOpen] = useState(false);
  // Request changes was pressed with no note to send: the card says how to add one.
  const [howToNote, setHowToNote] = useState(false);
  const exit = isExitPlanTool(tool.name);
  const plan = planOfInput(tool.input);
  const key = planNotesKey(messageId);
  // An older plan with no result was passed by (stopped, or answered in the terminal).
  const kept = useInboxStore((s) => (exit && !result && conversationId ? planPlace(s.messages[conversationId], tool.id) : 'unknown'));
  // Off the live tail the store may be behind the agent, so nothing there says the plan is still the one being asked.
  const liveTail = useContext(LiveTailContext);
  const place = kept === 'current' && !liveTail ? 'unknown' : kept;
  // The answer sent from this card that the queue still holds (saved with it, so it
  // survives a relaunch): on its way, refused, or settled with the server.
  const row = useInboxStore((s) => (exit && conversationId ? planAnswerRow(s.messages[conversationId], s.pendingMessages[conversationId], tool.id) : undefined));
  const answered = remembered?.answer ?? (row ? planAnswerOf(row.content) ?? undefined : undefined);
  // A row missing from the queue says something only while the plan itself is in these rows: with an
  // old window loaded the queue was not read for this plan, and its notes must not be dropped on that.
  const held = useInboxStore((s) => exit && !!conversationId && planHeld(s.messages[conversationId], tool.id));
  const went = useInboxStore((s) => held && !!conversationId && planAnswerWent(remembered, s.messages[conversationId]));
  const queued = planSendState(row, went);
  // Gone from the queue with nothing to show it went: it was cancelled (the daemon could not deliver it, or someone
  // took it out of the queue), so nothing was answered.
  const cancelled = !!remembered && held && !row && !went;
  // The daemon refused the answer (it came too late, or the plan's menu has no line for it): the plan is open
  // again at once, whatever the queue still says of that answer. One made after the refusal speaks for the card.
  const refused = useRefusedAfterSend(tool.id, row?.timestamp);
  const reopened = refused || cancelled;
  const state = reopened ? 'none' : queued;
  const sent = reopened ? undefined : answered;
  const waiting = planWaiting({ exit, resulted: !!result, canAnswer: canAnswer && !!conversationId, sent: !!sent, current: place === 'current' });
  const quotable = waiting && !!plan && !!noteBatchId;
  const notes = useInboxStore((s) => (noteBatchId ? (s.reviewComments[noteBatchId] ?? []).filter((c) => c.messageId === key).length : 0));
  const stale = exit && (!!result || place === 'passed');
  // Refused, and the person can still send it from here.
  const canRetry = state === 'failed' && !result && place === 'current' && canAnswer && !!conversationId;

  // A note is the person's words and is never dropped unsent. A plan answered
  // elsewhere, passed by, or started without them hands them to the message's
  // ordinary comments (the tray carries them with the next message); a Request
  // changes that went out has carried them. While its answer is on its way, or
  // refused and still to be sent again, they stay where they are. A refused answer
  // to a plan that moved on is dropped: its keys would answer what is asked now.
  useEffect(() => {
    if (!exit || !noteBatchId || !conversationId) return;
    const s = useInboxStore.getState();
    if (notes) {
      const fate = planNotesFate({ exit, stale, sent: sent ?? null, state, carried: planResultCarries(result, peekReviewBatch(noteBatchId, key)) });
      if (fate === 'move') s.moveReviewComments(noteBatchId, key, messageId);
      else if (fate === 'drop') (s.reviewComments[noteBatchId] ?? []).filter((c) => c.messageId === key).forEach((c) => s.removeReviewComment(noteBatchId, c.id));
    }
    // A refused answer leaves the queue too: read again later, it would speak for the next one.
    const drop = row && (refused || (stale && state === 'failed'));
    if (drop) s.removeOptimisticMessage(conversationId, row._clientId ?? row._id);
    if (drop || reopened) {
      _planSent.delete(sentKey);
      setRemembered(undefined);
    }
  }, [exit, stale, state, sent, reopened, notes, noteBatchId, conversationId, key, messageId, row, sentKey, result]);

  // The queue lets go of a settled row once the transcript has moved past it, so that it was settled is kept here.
  // Not for a card open again: the effect above has just forgotten that answer.
  useEffect(() => {
    if (reopened || !row?._isSettled || !remembered || remembered.settled) return;
    const settled: PlanSent = { ...remembered, settled: true };
    _planSent.set(sentKey, settled);
    setRemembered(settled);
  }, [reopened, row, remembered, sentKey]);

  // A long press on a block offers a note on it, under this plan's own key.
  const press = useMemo<MessageLongPress | null>(() => (quotable ? (_copies, unit) => {
    if (!unit) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    showActionSheet(undefined, [unitCommentItem(noteBatchId!, key, unit)]);
  } : null), [quotable, noteBatchId, key]);
  const anchor = useMemo(() => (quotable ? { conversationId: noteBatchId!, messageId: key } : null), [quotable, noteBatchId, key]);

  if (!exit) {
    if (!isEnterPlanTool(tool.name)) return null;
    return (
      <RNView style={styles.quiet}>
        <FontAwesome name="map-o" size={10} color={Theme.violet} />
        <RNText style={styles.quietText}>Entered plan mode</RNText>
      </RNView>
    );
  }

  const title = planTitle(plan);
  const body = planHasText(plan) ? (
    <MessageLongPressContext.Provider value={press}>
      <CommentAnchorContext.Provider value={anchor}>
        <CollapsibleBody fadeColor={waiting ? Theme.bgAlt : Theme.bg} height={260} large toggleColor={Theme.violet}>
          <MarkdownContent text={plan} baseStyle={[READ_TEXT, { color: Theme.text }]} isUser={false} />
        </CollapsibleBody>
      </CommentAnchorContext.Provider>
    </MessageLongPressContext.Provider>
  ) : null;

  const answer = (a: PlanAnswer) => {
    if (!conversationId || _planSent.has(sentKey)) return;
    // The notes ride the answer and stay in the batch until it is known to have gone: a
    // refused send can be tried again, and a plan that moved on hands them to the tray.
    const batch = a === 'changes' && noteBatchId ? peekReviewBatch(noteBatchId, key) : '';
    const content = planAnswerPayload(a, batch, tool.id);
    const store = useInboxStore.getState();
    // Queued before it is remembered: a remembered answer the queue does not hold reads as cancelled.
    // Both keep the one time, so a relaunch still reads this answer as made after the refusal it follows.
    const clientId = store.addOptimisticMessage(conversationId, content, undefined, undefined, noteCallSent(tool.id));
    _planSent.set(sentKey, { answer: a, clientId });
    setRemembered({ answer: a, clientId });
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    store.sendMessageWhenReady(conversationId, content, undefined, clientId);
  };

  const tryAgain = () => {
    if (!row || !conversationId) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // The store's one retry rule: the same bytes under the same client id. A send
    // that cannot be made leaves the row refused, and this button stays.
    retryPendingSend(conversationId, row._clientId ?? row._id, row.content ?? '').catch(() => {});
  };

  if (waiting) {
    const canChange = planCanRequestChanges(quotable, notes);
    // A plan with no text to read is not approved, only sent back.
    const readable = planHasText(plan);
    return (
      <RNView style={styles.card}>
        <RNView style={styles.head}>
          <FontAwesome name="map-o" size={13} color={Theme.violet} />
          <RNText style={styles.title} accessibilityRole="header">Plan</RNText>
        </RNView>
        {body ?? <RNText style={styles.noText}>No plan text</RNText>}
        <RNView style={styles.actions}>
          {readable ? (
            <>
              <Pressable onPress={() => answer('clear')} style={[styles.btn, styles.primary]} accessibilityRole="button">
                <RNText style={[styles.btnText, styles.primaryText]}>Start, clear context</RNText>
              </Pressable>
              <Pressable onPress={() => answer('keep')} style={styles.btn} accessibilityRole="button">
                <RNText style={styles.btnText}>Start, keep context</RNText>
              </Pressable>
            </>
          ) : null}
          <Pressable
            onPress={() => (canChange ? answer('changes') : setHowToNote(true))}
            style={[styles.btn, !canChange && styles.off]}
            accessibilityRole="button"
            accessibilityLabel={notes > 0 ? `Request changes, ${notes} ${notes === 1 ? 'note' : 'notes'}` : 'Request changes'}
            accessibilityHint={canChange ? undefined : 'Press and hold a part of the plan to add a note first'}
          >
            <RNText style={styles.btnText}>{notes > 0 ? `Request changes · ${notes}` : 'Request changes'}</RNText>
          </Pressable>
          {howToNote && !canChange ? <RNText style={styles.howTo} accessibilityLiveRegion="polite">Hold a line to comment</RNText> : null}
        </RNView>
      </RNView>
    );
  }

  const outcome = sent && !result ? (state === 'failed' ? `Not sent · ${PLAN_CHOICE[sent]}` : PLAN_CHOICE[sent]) : planOutcome(result);
  const line = (
    <>
      <FontAwesome name="map-o" size={11} color={Theme.violet} />
      <RNText style={styles.foldTitle} numberOfLines={1}>{title ?? 'Plan'}</RNText>
      {outcome ? <RNText style={[styles.foldMeta, result?.is_error && { color: Theme.red }]} numberOfLines={1}>{outcome}</RNText> : null}
      {body ? <FontAwesome name={open ? 'chevron-up' : 'chevron-down'} size={10} color={Theme.textDim} /> : null}
    </>
  );
  return (
    <RNView style={styles.fold}>
      {body ? (
        <Pressable
          onPress={() => setOpen((o) => !o)}
          style={styles.foldRow}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityLabel={`Plan ${title ?? ''}${outcome ? `, ${outcome}` : ''}`}
        >
          {line}
        </Pressable>
      ) : <RNView style={styles.foldRow}>{line}</RNView>}
      {open ? <RNView style={styles.foldBody}>{body}</RNView> : null}
      {canRetry ? (
        <Pressable onPress={tryAgain} style={[styles.btn, styles.retry]} accessibilityRole="button" accessibilityLabel={`Try again, ${PLAN_CHOICE[sent!]}`}>
          <RNText style={styles.btnText}>Try again</RNText>
        </Pressable>
      ) : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  quiet: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: 2 },
  quietText: { fontSize: 12, color: Theme.violet },
  card: {
    marginVertical: 6,
    padding: 12,
    gap: 10,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.violet + '60',
    backgroundColor: Theme.bgAlt,
  },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  title: { flex: 1, fontSize: 16, lineHeight: 22, fontWeight: '600', color: Theme.text },
  noText: { fontSize: 15, color: Theme.textMuted },
  actions: { gap: 8 },
  howTo: { fontSize: 14, color: Theme.textMuted },
  btn: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.violet + '70',
  },
  primary: { backgroundColor: Theme.violet, borderColor: Theme.violet },
  off: { opacity: 0.4 },
  retry: { marginTop: 4, alignSelf: 'flex-start' },
  btnText: { fontSize: 15, fontWeight: '500', color: Theme.violet },
  primaryText: { color: '#fff' },
  fold: { marginVertical: 2 },
  foldRow: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  foldTitle: { flex: 1, fontSize: 14, color: Theme.textMuted },
  foldMeta: { maxWidth: '60%', fontSize: 13, color: Theme.textDim },
  foldBody: { paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: Theme.violet + '40' },
}));
