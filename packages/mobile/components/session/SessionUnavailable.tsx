// What the phone says for a session the server will not hand over, inside the session's screen. The server answers the same "denied" for
// a deleted session, another person's private one and an expired temporary one, so the note names the first two and the account, and
// never falls back to another session. The owner of an expired temporary session is told so instead, as the web page is
// (ConversationUnavailable): that it expired, when its rows are deleted, and Keep. Both read the one rule, useExpiredOwnerMark, so a
// non-owner learns nothing and a lookup that failed claims nothing.
import { StyleSheet, Pressable, View } from 'react-native';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { useI18n } from '@codecast/web/hooks/useI18n';
import { keepSessionOrThrow, useExpiredOwnerMark, useKeepOnExpiredNote } from './temporaryControls';

export function SessionUnavailable({ id, failed, email }: { id: string; failed: boolean; email?: string | null }) {
  const Theme = useTheme();
  const { t } = useI18n();
  const { shown: mark, keeping, refused, keep } = useKeepOnExpiredNote(id, useExpiredOwnerMark(id, failed));
  if (mark) {
    return (
      <View style={styles.wrap} testID="session-expired">
        <Text style={styles.title}>{keeping ? t('Keeping this session') : t('This session expired')}</Text>
        {mark.row.title ? <Text style={styles.detail}>{mark.row.title}</Text> : null}
        {keeping ? null : <Text style={[styles.detail, { color: Theme.red }]}>{refused ? t('Not kept') : mark.line}</Text>}
        <Pressable onPress={() => keep(() => keepSessionOrThrow(t, id))} disabled={keeping} style={[styles.keep, keeping ? { opacity: 0.6 } : null]} accessibilityRole="button" accessibilityLabel={keeping ? t('Keeping this session') : t('Keep')} testID="session-expired-keep">
          <Text style={styles.keepText}>{keeping ? t('Keeping…') : t('Keep')}</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View style={styles.wrap}>
      <Text style={styles.title}>{failed ? "This conversation couldn't be loaded" : "This conversation isn't available"}</Text>
      <Text style={styles.detail}>
        {failed ? "The server didn't answer. Try again in a moment." : "It was deleted, or it belongs to someone who hasn't shared it with you."}
      </Text>
      {email ? <Text style={styles.detail}>Signed in as {email}</Text> : null}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  wrap: { alignItems: 'center' },
  title: { fontSize: 15, color: Theme.text, textAlign: 'center' },
  detail: { marginTop: 6, fontSize: 13, color: Theme.textDim, textAlign: 'center', maxWidth: 320 },
  keep: { marginTop: 16, minHeight: 44, minWidth: 88, paddingHorizontal: 20, justifyContent: 'center', alignItems: 'center', borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  keepText: { fontSize: 14, color: Theme.text },
}));
