// Codex on a machine, signed in from the phone: the machine runs
// `codex login --device-auth` and answers a page and a one-time code; the
// phone copies the code and opens the page. Mounting this asks the machine
// where its Codex sign-in stands, so it mounts only when the person asks.
// A login whose access token ran out is renewed by Codex itself, so that offers
// another check, not a sign-in. Signing in over a login or an API key ends what
// is in use, so it goes through the web's review, as an alert.
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import FontAwesome from '@expo/vector-icons/FontAwesome';
import { CLOUD_AGENT_PROVIDERS } from '@codecast/shared/contracts';
import { useCloudAgentLogin } from '@codecast/web/lib/useProviderKeyCommand';
import { codexSignInLedger } from '@codecast/web/components/consequential/codexSignInLedger';
import { ledgerLines } from '@codecast/web/components/consequential/roleOnline';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { copyToClipboard } from '@/lib/clipboard';
import { appAlert } from '@/lib/popups';
import type { AccountDevice } from './claudeSignIn';

export function CodexSignIn({ device }: { device: AccountDevice }) {
  const Theme = useTheme();
  const { view, replaces, waiting, timedOut, signIn, recheck, prompt } = useCloudAgentLogin(CLOUD_AGENT_PROVIDERS.codex.id, device);
  const machine = device.label || 'your computer';

  if (view.state === 'checking') {
    return <RNView style={styles.row}><ActivityIndicator size="small" color={Theme.textMuted} /><RNText style={styles.hint}>Checking Codex on {machine}</RNText></RNView>;
  }
  if (view.state === 'signed_in') {
    return (
      <RNView style={styles.row}>
        <FontAwesome name="check" size={13} color={Theme.green} />
        <RNText style={styles.hint}>Signed in{view.account ? ` as ${view.account}` : ''}{view.plan ? ` · ${view.plan}` : ''}</RNText>
      </RNView>
    );
  }
  if (prompt) {
    return (
      <RNView style={styles.card}>
        <RNText style={styles.hint}>Enter this code on the Codex page:</RNText>
        <RNText selectable style={styles.code}>{prompt.code}</RNText>
        <TouchableOpacity
          style={styles.primary}
          onPress={() => { void copyToClipboard(prompt.code); void WebBrowser.openBrowserAsync(prompt.url).then(() => recheck()); }}
          accessibilityRole="button"
        >
          <RNText style={styles.primaryText}>Copy code & open page</RNText>
          <FontAwesome name="external-link" size={13} color={Theme.bg} />
        </TouchableOpacity>
        {waiting && <RNView style={styles.row}><ActivityIndicator size="small" color={Theme.textMuted} /><RNText style={styles.hint}>Waiting for the sign-in</RNText></RNView>}
      </RNView>
    );
  }
  const problem = view.state === 'failed' ? view.error
    : view.state === 'expired' ? `${machine} still has its Codex login. Codex renews it the next time it is used there.`
    : view.state === 'signed_out' ? view.detail ?? 'Not signed in to Codex.'
    : 'detail' in view && view.detail ? view.detail : null;
  const signInOver = (over: 'login' | 'api_key') => {
    const l = codexSignInLedger({ machine, account: 'account' in view ? view.account : undefined, replaces: over });
    appAlert(l.name, ledgerLines(l).join('\n'), [
      { text: l.keep ?? 'Not now', style: 'cancel' },
      { text: l.confirm, style: 'destructive', onPress: () => void signIn({ deviceCode: true, confirmed: true }) },
    ]);
  };
  // Only a machine that said it has no login, or runs on an API key, is offered the sign-in; the rest check again.
  const offersSignIn = waiting || view.state === 'signed_out';
  return (
    <RNView style={styles.card}>
      {problem ? <RNText style={styles.hint}>{problem}</RNText> : null}
      {timedOut && <RNText style={[styles.hint, { color: Theme.red }]}>The sign-in didn&apos;t finish.</RNText>}
      {offersSignIn ? (
        <TouchableOpacity style={styles.primary} disabled={waiting} onPress={() => (replaces === 'api_key' ? signInOver('api_key') : void signIn({ deviceCode: true }))} accessibilityRole="button" testID="codex-sign-in">
          <RNText style={styles.primaryText}>{waiting ? 'Getting a code…' : 'Sign in to Codex'}</RNText>
        </TouchableOpacity>
      ) : (
        <TouchableOpacity style={styles.primary} onPress={() => void recheck()} accessibilityRole="button" testID="codex-recheck">
          <RNText style={styles.primaryText}>Check again</RNText>
        </TouchableOpacity>
      )}
      {view.state === 'expired' && !waiting && (
        <TouchableOpacity style={styles.quiet} onPress={() => signInOver('login')} accessibilityRole="button" testID="codex-sign-in-again">
          <RNText style={styles.quietText}>Codex there says it is signed out? Sign in again</RNText>
        </TouchableOpacity>
      )}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  card: { gap: Spacing.sm },
  hint: { fontSize: 12, color: Theme.textMuted, flexShrink: 1 },
  code: { fontSize: 26, fontWeight: '700', letterSpacing: 3, color: Theme.text, textAlign: 'center', paddingVertical: Spacing.sm },
  primary: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.md,
    paddingVertical: 12,
    borderRadius: 8,
    backgroundColor: Theme.accent,
  },
  quiet: { minHeight: 44, justifyContent: 'center' },
  quietText: { fontSize: 12, color: Theme.textMuted, textDecorationLine: 'underline' },
  primaryText: { fontSize: 14, fontWeight: '700', color: Theme.bg },
}));
