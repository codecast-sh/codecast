// The phone's "Since you looked" tile, right under the "you stopped here" row
// (web: components/conversation/RecapTile). It shares the web's whole read side:
// recapDue says whether this visit gets a tile, useRecap holds the note (the
// dwell, the retry, the stale rewrite, the cached store row, the dropped row),
// useSessionWaiting lists what waits on the person from the session's own open
// items, and recapTileView decides what is drawn. Only the drawing is native.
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
import { useRecap, type RecapBulletView } from '@codecast/web/hooks/useRecap';
import { useRecapSettings, useSessionRecapEnabled } from '@codecast/web/hooks/useRecapSettings';
import { useSessionWaiting } from '@codecast/web/hooks/useSessionWaiting';
import type { QueueItem } from '@codecast/web/lib/decisionQueue';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { recapDue } from '@codecast/web/lib/recapSetting';
import { recapTileView } from '@codecast/web/lib/recapTileView';
import { newCountLabel, type StoppedHere } from '@codecast/web/lib/stoppedHere';
import { MsgChip, MsgJumpProvider } from './MsgChip';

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
  const recap = useRecap(conversationId, visit.until, open);
  const waiting = useSessionWaiting(conversationId);
  // A press on the header keeps the tile: an empty note that goes away by itself must not take what was just pressed with it.
  const [pressed, setPressed] = useState(false);
  const view = recapTileView(recap, waiting.length, open, pressed);
  if (!view.visible) return null;
  const count = newCountLabel(visit);
  return (
    <View style={styles.tile} testID="recap-tile">
      <Pressable
        onPress={() => { void Haptics.selectionAsync().catch(() => {}); setPressed(true); setOpen(!open); }}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel="Since you looked"
        style={styles.header}
      >
        <Feather name={open ? 'chevron-down' : 'chevron-right'} size={14} color={Theme.textMuted} />
        <Text style={styles.title}>Since you looked</Text>
        {count ? <Text style={styles.meta}>{`${count} new`}</Text> : null}
        {waiting.length > 0 ? (
          <View style={styles.waitingPill} testID="recap-waiting-count"><Text style={styles.waitingText}>{`${waiting.length} waiting`}</Text></View>
        ) : null}
      </Pressable>
      {view.body ? (
        <MsgJumpProvider onJump={onJump}>
          <View style={styles.body}>
            {waiting.length > 0 ? (
              <Group title="Waiting on you">
                {waiting.map((item) => <WaitingRow key={item.key} item={item} onOpenPrompt={onOpenPrompt} />)}
              </Group>
            ) : null}
            {view.skeleton ? <Skeleton /> : null}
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

function Skeleton() {
  return (
    <View style={styles.skeleton} testID="recap-loading" accessibilityLabel="Loading">
      <View style={[styles.bar, { width: '75%' }]} />
      <View style={[styles.bar, { width: '50%' }]} />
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
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 10 },
  title: { fontSize: 14, fontWeight: '600', color: Theme.text },
  meta: { fontSize: 12, color: Theme.textMuted },
  waitingPill: { marginLeft: 'auto', backgroundColor: Theme.orange + '26', borderRadius: 10, paddingHorizontal: 8, paddingVertical: 1 },
  waitingText: { fontSize: 12, color: Theme.orange },
  body: { gap: 14, paddingHorizontal: 12, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.borderLight },
  group: { gap: 8 },
  groupTitle: { fontSize: 11, letterSpacing: 0.6, color: Theme.textMuted },
  bullet: { fontSize: 14, lineHeight: 20, color: Theme.text },
  skeleton: { gap: 8 },
  bar: { height: 12, borderRadius: 4, backgroundColor: Theme.borderLight },
  prompt: { gap: 8 },
  promptText: { fontSize: 14, lineHeight: 20, fontWeight: '500', color: Theme.text },
  open: { alignSelf: 'flex-start', borderWidth: 1, borderColor: Theme.borderLight, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 7 },
  openText: { fontSize: 14, fontWeight: '500', color: Theme.text },
}));
