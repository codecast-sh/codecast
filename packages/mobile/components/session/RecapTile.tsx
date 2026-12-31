// The phone's "Since you looked" tile, right under the "you stopped here" row
// (web: components/conversation/RecapTile). It shares the web's whole read side:
// recapDue says whether this visit gets a tile, useRecap reads the note from the
// store (the screen feeds and asks for it, hooks/useSessionVisit), useSessionWaiting
// lists what waits on the person from the session's own open items, and
// recapTileView decides what is drawn: what the row had when it mounted or what
// the last press took, with anything newer announced in the one header line.
// Only the drawing is native.
// A bullet's chip is the Ask sheet's MsgChip inside a MsgJumpProvider, so a tap
// scrolls the transcript the one way every surface does (hooks/useMessageJump).
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { DecisionCard } from '@/components/decisions/DecisionCard';
import { waitingAction, recapChipLabel } from '@/lib/recapTile';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { openQuestionFromMessages } from '@codecast/web/hooks/useDecisionQueue';
import { useRecap, useRecapLost, type RecapBulletView } from '@codecast/web/hooks/useRecap';
import { useRecapSettings, useSessionRecapEnabled } from '@codecast/web/hooks/useRecapSettings';
import { useSessionWaiting } from '@codecast/web/hooks/useSessionWaiting';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { recapDue } from '@codecast/web/lib/recapSetting';
import { recapDrawnNow, recapTileView } from '@codecast/web/lib/recapTileView';
import { newCountLabel, type StoppedHere } from '@codecast/web/lib/stoppedHere';
import { MsgChip, MsgJumpProvider } from './MsgChip';
import { RecapPulse } from './RecapPulse';

type Props = {
  conversationId: string;
  visit: StoppedHere;
  /** Where a chip goes: the transcript screen's jumpToMessage. */
  onJump: (messageId: string) => void;
  /** Take the reader to the question or permission prompt the session is parked on. */
  onOpenPrompt: () => void;
};

/** Drawn only when the person's settings say so for this visit, so a session that
 *  does not qualify mounts nothing, asks for nothing and subscribes to nothing else. */
export function RecapTile(props: Props) {
  const enabled = useSessionRecapEnabled(props.conversationId);
  const { prefs, open, setOpen } = useRecapSettings(props.conversationId);
  if (!enabled || !recapDue(prefs, props.visit)) return null;
  return <RecapBody {...props} open={open} setOpen={setOpen} />;
}

function RecapBody({ conversationId, visit, onJump, onOpenPrompt, open, setOpen }: Props & { open: boolean; setOpen: (open: boolean) => void }) {
  const Theme = useTheme();
  const recap = useRecap(conversationId, visit.until);
  const lost = useRecapLost(conversationId, visit.until);
  const waiting = useSessionWaiting(conversationId);
  // What this row has drawn: what it had when it mounted, or what the last press took. Anything newer is announced in the line and waits for a press (recapTileView).
  const [drawn, setDrawn] = useState(() => recapDrawnNow(recap, waiting.length));
  const view = recapTileView({ recap, waiting: waiting.length, open, drawn, lost });
  if (view.next !== drawn) setDrawn(view.next);
  if (!view.visible) return null;
  const count = newCountLabel(visit);
  const press = () => {
    void Haptics.selectionAsync().catch(() => {});
    if (view.press === 'reveal') {
      setDrawn(view.take);
      if (!open) setOpen(true);
    } else if (view.press) setOpen(view.press === 'unfold');
  };
  const status = view.status && { writing: 'Writing', ready: 'Note ready', empty: 'Nothing new', failed: 'No note' }[view.status];
  // The button reads the whole line aloud: a label of its own would hide the count, the status and what waits.
  const label = ['Since you looked', count ? `${count} new` : '', status ?? '', waiting.length > 0 ? `${waiting.length} waiting` : ''].filter(Boolean).join(', ');
  // The header's own corners are the card's less its border, so a pressed fill never squares them off.
  const corners = view.body ? styles.headerOpen : styles.headerClosed;
  const content = (
    <>
      <View style={styles.chevron}>{view.press ? <Feather name={view.expanded ? 'chevron-down' : 'chevron-right'} size={14} color={Theme.textMuted} /> : null}</View>
      <Text style={styles.title} numberOfLines={1}>Since you looked</Text>
      {count ? <Text style={styles.count} numberOfLines={1}>{`${count} new`}</Text> : null}
      {status ? (
        <View style={styles.status} testID="recap-status" accessibilityLiveRegion="polite">
          {view.status === 'writing' ? <RecapPulse /> : null}
          <Text style={[styles.meta, view.status === 'ready' && { color: Theme.cyan }]} numberOfLines={1}>{status}</Text>
        </View>
      ) : null}
      {waiting.length > 0 ? (
        <View style={styles.waitingPill} testID="recap-waiting-count"><Text style={styles.waitingText} numberOfLines={1}>{`${waiting.length} waiting`}</Text></View>
      ) : null}
    </>
  );
  return (
    <View style={styles.tile} testID="recap-tile">
      {view.press ? (
        <Pressable
          onPress={press}
          accessibilityRole="button"
          accessibilityState={{ expanded: view.expanded }}
          accessibilityLabel={label}
          style={({ pressed }) => [styles.header, corners, pressed && styles.headerPressed]}
        >
          {content}
        </Pressable>
      ) : (
        <View style={[styles.header, corners]} testID="recap-header">{content}</View>
      )}
      {view.body ? (
        <MsgJumpProvider onJump={onJump}>
          <View style={styles.body}>
            {view.waitingGroup ? (
              <Group title="Waiting on you">
                {waiting.map((item) => <WaitingRow key={item.key} item={item} onOpenPrompt={onOpenPrompt} />)}
              </Group>
            ) : null}
            {view.did.length > 0 ? <Group title="What the agent did">{view.did.map((b, i) => <Bullet key={i} bullet={b} />)}</Group> : null}
            {view.changed.length > 0 ? <Group title="What changed">{view.changed.map((b, i) => <Bullet key={i} bullet={b} />)}</Group> : null}
          </View>
        </MsgJumpProvider>
      ) : null}
    </View>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View style={styles.group} accessibilityLabel={title}>
      <Text style={styles.groupTitle}>{title.toUpperCase()}</Text>
      {children}
    </View>
  );
}

/** A bullet and the chip that opens the message it came from, which reads the time it was written (a note counts its own messages, so a number would be mistaken for Ask's `msg N`). */
function Bullet({ bullet }: { bullet: RecapBulletView }) {
  // From a hook, so the label drops the date once the day turns.
  const now = useCoarseNow(60_000);
  return (
    <Text style={styles.bullet} testID="recap-bullet">
      {`${bullet.text} `}
      <MsgChip messageId={bullet.message_id}>{recapChipLabel(bullet.at, now)}</MsgChip>
    </Text>
  );
}

/** One open question or decision. A decision is answered by the phone's own decision card, its real options and all. A prompt the session is parked on is answered where it sits in the transcript, so its row opens it there. */
function WaitingRow({ item, onOpenPrompt }: { item: QueueItem; onOpenPrompt: () => void }) {
  const action = waitingAction(item);
  // The question as the transcript asks it: the item itself only carries the session's title until its messages are read.
  const asked = useInboxStore((s) => (action.kind === 'prompt' ? openQuestionFromMessages(s.messages[item.conversationId] as never)?.question.question : undefined));
  if (action.kind === 'decision') return <DecisionCard decisionRef={action.decisionId} />;
  return (
    <View style={styles.prompt} testID="recap-waiting-prompt">
      <Text style={styles.promptText}>{asked || item.question}</Text>
      <Pressable onPress={onOpenPrompt} accessibilityRole="button" style={styles.open}>
        <Text style={styles.openText}>Open</Text>
      </Pressable>
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  tile: { marginHorizontal: 12, marginBottom: 12, backgroundColor: Theme.card, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  header: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, rowGap: 2, minHeight: 40, paddingHorizontal: 12, paddingVertical: 10 },
  headerOpen: { borderTopLeftRadius: 9, borderTopRightRadius: 9 },
  headerClosed: { borderRadius: 9 },
  headerPressed: { backgroundColor: Theme.borderLight },
  chevron: { width: 14, height: 14, flexShrink: 0 },
  // The line is one line at ordinary text sizes. At the largest text it is wider than the phone: the status and then the count give way (an ellipsis), and what still does not fit wraps to a second line, so the title, the pill and the chevron stay whole and inside the card.
  status: { flexShrink: 2, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
  title: { fontSize: 14, fontWeight: '600', color: Theme.text, flexShrink: 0, maxWidth: '100%' },
  count: { fontSize: 12, color: Theme.textMuted, flexShrink: 1, minWidth: 0 },
  meta: { fontSize: 12, color: Theme.textMuted, flexShrink: 1, minWidth: 0 },
  waitingPill: { flexShrink: 0, marginLeft: 'auto', backgroundColor: Theme.orange + '26', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 1 },
  waitingText: { fontSize: 12, color: Theme.orange },
  body: { gap: 14, paddingHorizontal: 12, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.borderLight },
  group: { gap: 8 },
  groupTitle: { fontSize: 11, letterSpacing: 0.6, color: Theme.textMuted },
  bullet: { fontSize: 14, lineHeight: 20, color: Theme.text },
  prompt: { gap: 8 },
  promptText: { fontSize: 14, lineHeight: 20, fontWeight: '500', color: Theme.text },
  open: { alignSelf: 'flex-start', borderWidth: 1, borderColor: Theme.borderLight, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 7 },
  openText: { fontSize: 14, fontWeight: '500', color: Theme.text },
}));
