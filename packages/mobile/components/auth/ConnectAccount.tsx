import { useState } from 'react';
import { ActivityIndicator, StyleSheet, TouchableOpacity } from 'react-native';
import { useMutation } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import { humanizeConvexError } from '@codecast/shared/contracts';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { Text } from '@/components/Themed';
import { FontSize, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { useAuth } from '@/lib/auth';
import { appAlert, appPrompt } from '@/lib/popups';

/**
 * The way out of a new, empty account for someone who already has one: another address, Apple's
 * Hide My Email, or an older account whose address was never proven, makes a
 * sign-in open a second account (convex/accountEmail.ts). They name their
 * account's address, enter the code mailed to it, and sign in again.
 */
export function ConnectAccount() {
  const Theme = useTheme();
  const { signOut } = useAuth();
  const { data: offered } = useQueryNoThrow(api.accountEmail.canConnectAccount, {});
  const request = useMutation(api.accountEmail.requestAccountConnect);
  const confirm = useMutation(api.accountEmail.confirmAccountConnect);
  const [busy, setBusy] = useState(false);

  if (offered !== true) return null;

  const run = async (step: () => Promise<void>) => {
    setBusy(true);
    try {
      await step();
    } catch (error) {
      appAlert("Couldn't connect", humanizeConvexError(error, 'Check your connection and try again.'));
    } finally {
      setBusy(false);
    }
  };

  const askCode = (email: string, message = `Sent to ${email}`) =>
    appPrompt('Enter the code', {
      message,
      placeholder: 'ABCDE23456',
      confirm: 'Connect',
      accepts: (text) => text.replace(/[^a-z0-9]/gi, '').length === 10,
      onSubmit: (code) => void run(async () => {
        const result = await confirm({ email, code: code.trim() });
        if (!result.connected) return askCode(email, result.error);
        appAlert('Account connected', 'Sign in the same way once more to open it.', [
          { text: 'Sign in again', onPress: () => void signOut() },
        ]);
      }),
    });

  const askEmail = () =>
    appPrompt('Your account\'s email', {
      placeholder: 'you@example.com',
      confirm: 'Send code',
      accepts: (text) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim()),
      onSubmit: (email) => void run(async () => askCode((await request({ email })).sent_to)),
    });

  return (
    <TouchableOpacity style={styles.button} onPress={askEmail} disabled={busy} activeOpacity={0.7} accessibilityRole="button">
      {busy ? <ActivityIndicator color={Theme.accentAmber} /> : <Text style={styles.label}>Open my existing account</Text>}
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  button: { minHeight: 44, justifyContent: 'center', paddingHorizontal: Spacing.lg, marginTop: Spacing.sm },
  label: { color: Theme.accentAmber, fontSize: FontSize.md, fontWeight: '600' },
}));
