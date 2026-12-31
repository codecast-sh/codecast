// Mobile twin of web's LateAnswerBlock: an answer to a plan or a question that
// arrived after what it answered had gone. Nothing was pressed, and the words
// written with it are kept here whole and can be sent as a message.
import { Pressable, StyleSheet, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import type { LateAnswerNotice } from '@codecast/shared/contracts/lateAnswer';
import { Text as RNText } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { formatRelativeTime } from '@/components/sessionFormat';
import { useLateAnswerResend } from '@codecast/web/hooks/useLateAnswerResend';
import { useMountEffect } from '@codecast/web/hooks/useMountEffect';
import { noteCallRefused } from '@codecast/web/lib/lateRefusals';

export function LateAnswerRail({ notice, conversationId, timestamp }: { notice: LateAnswerNotice; conversationId?: string; timestamp?: number }) {
  const Theme = useTheme();
  const { offered, sent, send } = useLateAnswerResend(notice.notes, conversationId, timestamp);
  // The card that sent the refused answer is open again.
  useMountEffect(() => { if (notice.call && timestamp) noteCallRefused(notice.call, timestamp); });
  const press = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    send();
  };
  return (
    <RNView style={[styles.rail, { borderLeftColor: Theme.orange + '99', backgroundColor: Theme.orange + '0d' }]}>
      <Feather name="alert-triangle" size={12} color={Theme.orange} style={styles.icon} />
      <RNView style={styles.body}>
        <RNText style={[styles.text, { color: Theme.textMuted }]}>{notice.said}</RNText>
        {!!notice.notes && <RNText selectable style={[styles.text, { color: Theme.text }]}>{notice.notes}</RNText>}
        {offered && (
          <Pressable disabled={sent} onPress={press} hitSlop={8} style={styles.action} accessibilityRole="button">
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
