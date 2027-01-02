// The phone's twin of web's LeavingLogins and of the machine page's login line: the same words (web lib/loginNotices).
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { reviewSwitch } from '@/lib/reviewSwitch';
import { leavingNotices, loginsFrom, loginsFromWords, type LoginMachine } from '@codecast/web/lib/loginNotices';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useT } from '@codecast/web/hooks/useI18n';
import { useInboxStore } from '@codecast/web/store/inboxStore';

/** A login that is signed out on this computer and about to leave the person's machines, with the two answers to it. */
export function LeavingLogins({ d, devices }: { d: LoginMachine; devices: LoginMachine[] }) {
  useTheme();
  const t = useT();
  const now = useCoarseNow(60_000);
  const answer = (login: string, since: number, says: 'remove' | 'keep') => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    useInboxStore.getState().answerLeavingLogin(d.device_id, login, since, says);
  };
  return leavingNotices(d, devices, now, t).map((n) => (
    <View key={n.login} style={styles.box} testID="leaving-login">
      <Text style={styles.words}>{n.words}</Text>
      {!n.begun && (
        <View style={styles.acts}>
          {n.answered !== 'remove' && (
            <TouchableOpacity style={styles.act} accessibilityRole="button" activeOpacity={0.6} onPress={() => reviewSwitch(n.review, () => answer(n.login, n.since, 'remove'), true)}>
              <Text style={styles.actText}>{t('Remove now')}</Text>
            </TouchableOpacity>
          )}
          {n.answered !== 'keep' && (
            <TouchableOpacity style={styles.act} accessibilityRole="button" activeOpacity={0.6} onPress={() => answer(n.login, n.since, 'keep')}>
              <Text style={styles.actText}>{t('Keep it there')}</Text>
            </TouchableOpacity>
          )}
        </View>
      )}
    </View>
  ));
}

/** On a machine: which computer its logins come from, where another one's were refused. */
export function LoginsFrom({ d, devices }: { d: LoginMachine; devices: LoginMachine[] }) {
  useTheme();
  const t = useT();
  return loginsFrom(d.device_id, devices).map((x) => <Text key={x.logins.join()} style={styles.from}>{loginsFromWords(x, t)}</Text>);
}

const styles = themedStyles((Theme) => StyleSheet.create({
  box: { marginHorizontal: Spacing.lg, marginBottom: Spacing.md, padding: Spacing.md, borderRadius: 8, backgroundColor: Theme.yellow + '14' },
  words: { fontSize: 14, lineHeight: 19, color: Theme.text },
  acts: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  act: { minHeight: 40, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.yellow + '88' },
  actText: { fontSize: 14, fontWeight: '600', color: Theme.text },
  from: { fontSize: 13, color: Theme.textMuted, marginTop: 2 },
}));
