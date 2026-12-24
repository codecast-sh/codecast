// An agent's plan in the transcript. Waiting on the person, it shows the plan's
// text (clipped, quotable block by block) and three answers; answered, it folds
// to one line that opens to the text again. Entering plan mode stays a quiet row.
// The rules (which key answers what, the payload, when the card is live) are the
// web's (web/lib/planReview); the answer rides the outbox as the ask card's does.
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import * as Haptics from 'expo-haptics';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { takeReviewBatch } from '@codecast/web/lib/reviewActions';
import {
  PLAN_CHOICE, isEnterPlanTool, isExitPlanTool, planAnswerPayload, planCanRequestChanges,
  planNotesKey, planOfInput, planOutcome, planPlace, planTitle, planWaiting, type PlanAnswer,
} from '@codecast/web/lib/planReview';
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
// transcript echoes the answer.
const _planSent = new Map<string, PlanAnswer>();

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
  const [sent, setSent] = useState<PlanAnswer | undefined>(() => _planSent.get(sentKey));
  const [open, setOpen] = useState(false);
  const exit = isExitPlanTool(tool.name);
  const plan = planOfInput(tool.input);
  const key = planNotesKey(messageId);
  // An older plan with no result was passed by (stopped, or answered in the terminal).
  const place = useInboxStore((s) => (exit && !result && conversationId ? planPlace(s.messages[conversationId], tool.id) : 'unknown'));
  const waiting = planWaiting({ exit, resulted: !!result, canAnswer: canAnswer && !!conversationId, sent: !!sent, current: place === 'current' });
  const quotable = waiting && !!plan && !!noteBatchId;
  const notes = useInboxStore((s) => (noteBatchId ? (s.reviewComments[noteBatchId] ?? []).filter((c) => c.messageId === key).length : 0));
  const stale = exit && (!!result || place === 'passed');

  // A plan answered elsewhere, or passed by, takes nothing more: its notes would
  // otherwise sit in the batch unseen.
  useEffect(() => {
    if (!stale || !noteBatchId || !notes) return;
    const s = useInboxStore.getState();
    (s.reviewComments[noteBatchId] ?? []).filter((c) => c.messageId === key).forEach((c) => s.removeReviewComment(noteBatchId, c.id));
  }, [stale, noteBatchId, notes, key]);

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
  const body = plan ? (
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
    const batch = a === 'changes' && noteBatchId ? takeReviewBatch(noteBatchId, key) : '';
    _planSent.set(sentKey, a);
    setSent(a);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const content = planAnswerPayload(a, batch);
    const store = useInboxStore.getState();
    const clientId = store.addOptimisticMessage(conversationId, content);
    store.sendMessageWhenReady(conversationId, content, undefined, clientId);
  };

  if (waiting) {
    const canChange = planCanRequestChanges(quotable, notes);
    return (
      <RNView style={styles.card}>
        <RNView style={styles.head}>
          <FontAwesome name="map-o" size={13} color={Theme.violet} />
          <RNText style={styles.title} numberOfLines={3} accessibilityRole="header">{title ?? 'Plan'}</RNText>
        </RNView>
        {body ?? <RNText style={styles.noText}>No plan text</RNText>}
        <RNView style={styles.actions}>
          <Pressable onPress={() => answer('clear')} style={[styles.btn, styles.primary]} accessibilityRole="button">
            <RNText style={[styles.btnText, styles.primaryText]}>Start, clear context</RNText>
          </Pressable>
          <Pressable onPress={() => answer('keep')} style={styles.btn} accessibilityRole="button">
            <RNText style={styles.btnText}>Start, keep context</RNText>
          </Pressable>
          <Pressable
            onPress={() => answer('changes')}
            disabled={!canChange}
            style={[styles.btn, !canChange && styles.off]}
            accessibilityRole="button"
            accessibilityState={{ disabled: !canChange }}
            accessibilityLabel={notes > 0 ? `Request changes, ${notes} ${notes === 1 ? 'note' : 'notes'}` : 'Request changes'}
            accessibilityHint={canChange ? undefined : 'Press and hold a part of the plan to add a note first'}
          >
            <RNText style={styles.btnText}>{notes > 0 ? `Request changes · ${notes}` : 'Request changes'}</RNText>
          </Pressable>
        </RNView>
      </RNView>
    );
  }

  const outcome = sent && !result ? PLAN_CHOICE[sent] : planOutcome(result);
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
  btnText: { fontSize: 15, fontWeight: '500', color: Theme.violet },
  primaryText: { color: '#fff' },
  fold: { marginVertical: 2 },
  foldRow: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 },
  foldTitle: { flexShrink: 1, fontSize: 14, color: Theme.textMuted },
  foldMeta: { flexShrink: 2, fontSize: 13, color: Theme.textDim },
  foldBody: { paddingLeft: 12, borderLeftWidth: 2, borderLeftColor: Theme.violet + '40' },
}));
