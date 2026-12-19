// "Ask this session" on the phone: the web panel (AskSessionPanel) as a bottom
// sheet. A question typed here is a side answer, the same row the web's `/btw`
// and panel make: it paints pending at once in the store's sideAnswers
// collection, the server's cheap-model read answers it, and it never reaches
// the agent. The rows come from the web's hook (useSideAnswers), the answer is
// the app's markdown, and every `msg N` in it is a chip. A tap on a chip closes
// the sheet and then jumps: the person comes to read the message in place, and
// the answer is one tap away again (the rows are kept on the server).
import { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text, TextInput } from '@/components/Themed';
import { BottomSheet, useRunAfterDismiss } from '@/components/BottomSheet';
import { MarkdownContent } from '@/components/MarkdownRenderer';
import { formatRelativeTime } from '@/components/sessionFormat';
import { themedStyles, useTheme } from '@/constants/Theme';
import { askEntries, canAsk, draftAfterRefusal, newestSignature, type AskEntry } from '@/lib/askSheet';
import { MsgJumpProvider } from './MsgChip';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useSideAnswers } from '@codecast/web/hooks/useSideAnswers';
import { sendSideQuestion } from '@codecast/web/lib/sideAnswers';

export function AskSessionSheet({ conversationId, visible, onClose, onJump }: {
  conversationId: string;
  visible: boolean;
  onClose: () => void;
  /** Where a `msg N` chip goes: the transcript screen's jumpToMessage. */
  onJump: (messageId: string) => void;
}) {
  // The side answers feed is a live subscription: it starts when the sheet is
  // first opened, not with every session screen. It then stays mounted, feed
  // and 30 s clock included, until the person leaves the session: closing the
  // sheet keeps the typed draft and the answers on screen for the next open,
  // which unmounting would lose, and the cost is one small subscription.
  // The screen keys this by conversation, so another session starts clean.
  const [opened, setOpened] = useState(false);
  if (visible && !opened) setOpened(true);
  return opened ? <Sheet conversationId={conversationId} visible={visible} onClose={onClose} onJump={onJump} /> : null;
}

function Sheet({ conversationId, visible, onClose, onJump }: { conversationId: string; visible: boolean; onClose: () => void; onJump: (messageId: string) => void }) {
  const Theme = useTheme();
  const { height } = useWindowDimensions();
  const now = useCoarseNow(30_000);
  const entries = askEntries(useSideAnswers(conversationId), now);
  const [draft, setDraft] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  const newest = newestSignature(entries);
  const lastNewest = useRef('');
  // A chip jumps once the sheet has left (iOS cannot move the view behind a sheet that is still leaving).
  const after = useRunAfterDismiss(onClose);

  const ask = (question: string, restore?: boolean) => {
    setRefusal(null);
    void sendSideQuestion(conversationId, question).then((text) => {
      if (!text) return;
      setRefusal(text);
      if (restore) setDraft((current) => draftAfterRefusal(current, question));
    });
  };
  const submit = () => {
    if (!canAsk(draft)) return;
    const asked = draft;
    setDraft('');
    void Haptics.selectionAsync().catch(() => {});
    ask(asked, true);
  };

  return (
    <BottomSheet visible={visible} onClose={onClose} onDismiss={after.onDismiss}>
      <Text style={styles.title}>Ask this session</Text>
      <MsgJumpProvider onJump={(messageId) => after.run(() => onJump(messageId))}>
        {entries.length > 0 && (
          <ScrollView
            ref={scrollRef}
            style={{ maxHeight: height * 0.5 }}
            showsVerticalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() => {
              // The newest row changed (a question added, or its answer landed): show it.
              if (newest !== lastNewest.current) { lastNewest.current = newest; scrollRef.current?.scrollToEnd({ animated: true }); }
            }}
          >
            {entries.map((e) => <Entry key={e.key} entry={e} onAskAgain={() => ask(e.question)} />)}
          </ScrollView>
        )}
      </MsgJumpProvider>
      {refusal && <Text style={styles.refusal}>{refusal}</Text>}
      <View style={styles.inputRow}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder={entries.length > 0 ? 'Ask another' : 'What did this session change in…'}
          placeholderTextColor={Theme.textMuted0}
          multiline
          maxLength={2000}
          autoFocus={entries.length === 0}
        />
        <Pressable
          onPress={submit}
          disabled={!canAsk(draft)}
          accessibilityRole="button"
          accessibilityLabel="Ask"
          style={[styles.send, !canAsk(draft) && styles.sendDisabled]}
        >
          <Text style={styles.sendText}>Ask</Text>
        </Pressable>
      </View>
    </BottomSheet>
  );
}

function Entry({ entry, onAskAgain }: { entry: AskEntry; onAskAgain: () => void }) {
  const Theme = useTheme();
  const { view } = entry;
  return (
    <View style={styles.entry} testID="ask-entry">
      <View style={styles.entryHead}>
        <Text style={styles.question} numberOfLines={3}>{entry.question}</Text>
        <Text style={styles.when}>{formatRelativeTime(entry.at)}</Text>
      </View>
      {view.kind === 'answered' ? (
        <>
          <MarkdownContent text={entry.markdown ?? view.answer} baseStyle={styles.answer} />
          {entry.partial && <Text style={styles.partial}>Long session: its middle was not read</Text>}
        </>
      ) : view.kind === 'failed' ? (
        <View style={styles.failedRow}>
          <Text style={styles.failed}>{view.message}</Text>
          <Pressable onPress={onAskAgain} accessibilityRole="button" hitSlop={8}>
            <Text style={styles.again}>Ask again</Text>
          </Pressable>
        </View>
      ) : (
        <View style={styles.pending}>
          <ActivityIndicator size="small" color={Theme.cyan} />
          <Text style={styles.pendingText}>Reading the session</Text>
        </View>
      )}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  title: { fontSize: 13, fontWeight: '600', color: Theme.textMuted, marginBottom: 6 },
  entry: { paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.border + '80' },
  entryHead: { flexDirection: 'row', alignItems: 'baseline', gap: 8, marginBottom: 6 },
  question: { flex: 1, fontSize: 12, fontWeight: '500', color: Theme.textMuted },
  when: { fontSize: 11, color: Theme.textDim },
  answer: { fontSize: 14, lineHeight: 20, color: Theme.text },
  partial: { alignSelf: 'flex-start', marginTop: 8, fontSize: 11, color: Theme.textMuted, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.yellow + '66' },
  failedRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8 },
  failed: { flex: 1, fontSize: 13, color: Theme.red },
  again: { fontSize: 13, color: Theme.cyan },
  pending: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pendingText: { fontSize: 13, color: Theme.textMuted },
  refusal: { fontSize: 12, color: Theme.red, marginTop: 6 },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginTop: 10 },
  input: { flex: 1, maxHeight: 120, fontSize: 16, color: Theme.text, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, borderWidth: 1, borderColor: Theme.border + '80', backgroundColor: Theme.bg },
  send: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10, backgroundColor: Theme.cyan },
  sendDisabled: { opacity: 0.4 },
  sendText: { fontSize: 15, fontWeight: '600', color: '#fff' },
}));
