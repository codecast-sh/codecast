// Where GitHub sends the phone back after installing the Codecast app on an
// account. The install is finished here, as the person signed in to this app.
import { useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useAction } from 'convex/react';
import Feather from '@expo/vector-icons/Feather';
import { api } from '@codecast/convex/convex/_generated/api';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { finishReturnedInstall, type InstallResult, type InstallReturnParams } from '@/lib/appInstallMint';

export default function GithubAppReturnScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const params = useLocalSearchParams<InstallReturnParams>();
  const confirm = useAction(api.oauthConnectors.confirmConnection);
  const [result, setResult] = useState<InstallResult | null>(null);
  const started = useRef(false);

  useWatchEffect(() => {
    if (started.current) return;
    started.current = true;
    void finishReturnedInstall(params, confirm).then(setResult);
  }, [params, confirm]);

  return (
    <RNView style={styles.page}>
      <Stack.Screen options={{ title: 'GitHub App', headerBackTitle: 'Back' }} />
      {result === null ? (
        <ActivityIndicator color={Theme.textMuted} />
      ) : (
        <>
          <Feather name={result.ok ? 'check-circle' : 'alert-circle'} size={32} color={result.ok ? Theme.green : Theme.red} />
          <RNText style={styles.line}>{result.ok ? 'GitHub App installed' : result.message}</RNText>
          <TouchableOpacity style={styles.button} accessibilityRole="button" onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}>
            <RNText style={styles.buttonText}>Done</RNText>
          </TouchableOpacity>
        </>
      )}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  page: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: Spacing.lg, padding: Spacing.xl, backgroundColor: Theme.bg },
  line: { fontSize: 15, lineHeight: 21, textAlign: 'center', color: Theme.text },
  button: { paddingVertical: 10, paddingHorizontal: 24, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  buttonText: { fontSize: 14, fontWeight: '600', color: Theme.text },
}));
