// The one line a session shows after it turned ordinary on its own (a subagent, a task, a plan, a decision, a published page, a
// share, a commit), until it is dismissed.
import { Pressable, StyleSheet, View } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { permanentNotice } from '@codecast/shared/contracts/temporarySessions';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { dismissNotice } from './temporaryControls';

export function TemporaryNoticeBar({ conversationId }: { conversationId: string }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const row = useInboxStore((s) => s.temporarySessions?.[conversationId]);
  if (!row || row.phase !== 'permanent') return null;
  return (
    <View style={styles.bar} testID="temporary-notice">
      <Text style={styles.words} numberOfLines={2}>{permanentNotice(t, row.permanent_reason)}</Text>
      <Pressable onPress={() => { void dismissNotice(t, conversationId); }} hitSlop={10} style={styles.close} accessibilityRole="button" accessibilityLabel={t('Dismiss')} testID="temporary-notice-dismiss">
        <Feather name="x" size={16} color={Theme.textMuted} />
      </Pressable>
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 12, marginVertical: 6, paddingLeft: 12, paddingRight: 4, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border, backgroundColor: Theme.bgAlt },
  words: { flex: 1, fontSize: 13, lineHeight: 18, color: Theme.text, paddingVertical: 8 },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
}));
