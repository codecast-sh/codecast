// Mobile twin of web's LateAnswerBlock: an answer to a plan or a question that
// arrived after what it answered had gone. Nothing was pressed, and the words
// written with it are kept here whole and can be sent as a message.
import { useState } from 'react';
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import type { LateAnswerNotice } from '@codecast/shared/contracts/lateAnswer';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { formatRelativeTime } from '@/components/sessionFormat';
import { useInboxStore } from '@codecast/web/store/inboxStore';

export function LateAnswerRail({ notice, conversationId, timestamp }: { notice: LateAnswerNotice; conversationId?: string; timestamp?: number }) {
  const Theme = useTheme();
  const [sent, setSent] = useState(false);
  const canSend = !!notice.notes && !!conversationId;
  const send = () => {
    if (!conversationId) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    useInboxStore.getState().sendMessage(conversationId, notice.notes);
    setSent(true);
  };
  return (
    <RNView style={[styles.rail, { borderLeftColor: Theme.orange + '99', backgroundColor: Theme.orange + '0d' }]}>
      <Feather name="alert-triangle" size={12} color={Theme.orange} style={styles.icon} />
      <RNView style={styles.body}>
        <RNText style={[styles.text, { color: Theme.textMuted }]}>{notice.said}</RNText>
        {!!notice.notes && <RNText selectable style={[styles.text, { color: Theme.text }]}>{notice.notes}</RNText>}
        {canSend && (
          <Pressable disabled={sent} onPress={send} hitSlop={8} style={styles.action} accessibilityRole="button">
            <RNText style={[styles.text, styles.actionText, { color: sent ? Theme.textDim : Theme.accent }]}>{sent ? 'Sent' : 'Send again'}</RNText>
          </Pressable>
        )}
      </RNView>
      {!!timestamp && <RNText style={[styles.time, { color: Theme.textDim }]}>{formatRelativeTime(timestamp)}</RNText>}
    </RNView>
  );
}

const styles = StyleSheet.create({
  rail: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginHorizontal: 14, marginVertical: 4, paddingHorizontal: 10, paddingVertical: 7, borderLeftWidth: 2, borderRadius: 4 },
  icon: { marginTop: 3 },
  body: { flex: 1, minWidth: 0, gap: 6 },
  text: { fontSize: 12, lineHeight: 18 },
  action: { alignSelf: 'flex-start' },
  actionText: { fontWeight: '600' },
  time: { fontSize: 10, lineHeight: 18 },
});
