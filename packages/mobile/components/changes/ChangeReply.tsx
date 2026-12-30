// The change's one reply box (docs/architecture/changes.md CH12), held at the foot of its screen: it sends to the session
// shipping it, naming this change, since that session may have written several.
import { useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView, type TextInput as RNTextInput } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import FontAwesome from '@/components/glyphs/FontAwesome';
import type { CodeChangeRow, CodeChangeSession } from '@codecast/shared/contracts/codeChange';
import { useT } from '@codecast/web/hooks/useI18n';
import { Text as RNText, TextInput } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { DICTATE_SEND_SLOP, DictateControls } from '@/components/DictateControls';
import { dispatchComposerSend } from '@/components/session/MessageComposer';
import { useKeyboardUp } from '@/hooks/useKeyboardUp';
import { useDictation } from '@/lib/dictation';
import { replyContent, sessionName } from '@/lib/changeScreen';

export function ChangeReply({ to, change }: { to: CodeChangeSession; change: Pick<CodeChangeRow, 'short_id' | 'title'> }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const { bottom } = useSafeAreaInsets();
  const keyboardUp = useKeyboardUp();
  const [text, setText] = useState('');
  const [sent, setSent] = useState(false);
  const [writing, setWriting] = useState(false);
  const input = useRef<RNTextInput>(null);
  const write = (next: string | ((was: string) => string)) => { setText(next); setSent(false); };
  const dictation = useDictation({ value: text, onChangeText: write, inputRef: input });
  const latest = useRef('');
  latest.current = text.trim();
  const send = () => {
    const said = latest.current;
    if (!said) return;
    dispatchComposerSend(to.conversation_id, replyContent(change, said), undefined, said);
    setText('');
    setSent(true);
  };
  // Another field on the screen is being written in: the keyboard's room is that field's.
  if (keyboardUp && !writing) return null;
  const said = text.trim();
  const label = t('Message {name}', { name: sessionName(to) ?? t('its session') });
  return (
    <RNView style={[styles.bar, { paddingBottom: Spacing.sm + (keyboardUp ? 0 : bottom) }]} testID="change-reply">
      <TextInput
        ref={input}
        style={styles.input}
        value={text}
        onChangeText={write}
        onFocus={() => setWriting(true)}
        onBlur={() => setWriting(false)}
        onSelectionChange={dictation.onSelectionChange}
        placeholder={dictation.placeholder(label)}
        placeholderTextColor={Theme.textMuted0}
        accessibilityLabel={label}
        multiline
        testID="change-reply-input"
      />
      {sent ? (
        <TouchableOpacity style={styles.sent} onPress={() => router.push(`/session/${to.conversation_id}` as never)} activeOpacity={0.6} accessibilityRole="link" accessibilityLiveRegion="polite" testID="change-reply-sent">
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.sentText}>{t('Sent')}</RNText>
        </TouchableOpacity>
      ) : null}
      <RNView style={styles.dictate}><DictateControls dictation={dictation} look="bare" /></RNView>
      <TouchableOpacity
        style={[styles.send, !said && styles.off]}
        onPress={() => dictation.send(send)}
        disabled={!said}
        // Beside the dictation controls, send's target starts at its own edge.
        hitSlop={dictation.shown ? DICTATE_SEND_SLOP : 4}
        accessibilityRole="button"
        accessibilityLabel={t('Send')}
        accessibilityState={{ disabled: !said, ...(dictation.sendWaiting ? { busy: true } : {}) }}
        testID="change-reply-send"
      >
        {dictation.sendWaiting ? <ActivityIndicator size="small" color={Theme.accent} /> : <FontAwesome name="arrow-up" size={14} color={Theme.accent} />}
      </TouchableOpacity>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, paddingHorizontal: Spacing.md, paddingTop: Spacing.sm, backgroundColor: Theme.bgAlt, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.borderLight },
  input: { flex: 1, backgroundColor: Theme.bg, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight, paddingHorizontal: Spacing.md, paddingVertical: 10, fontSize: 14, color: Theme.text, minHeight: 40, maxHeight: 120 },
  dictate: { height: 40, justifyContent: 'center' },
  send: { width: 36, height: 40, alignItems: 'center', justifyContent: 'center' },
  off: { opacity: 0.3 },
  sent: { minHeight: 40, justifyContent: 'center' },
  sentText: { fontSize: 13, color: Theme.blue },
}));
