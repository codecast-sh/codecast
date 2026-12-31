// Servers on the phone: the codecast servers this phone is signed in to (say a
// self-hosted one and codecast.sh). A tap on one switches the app to it, with
// nothing signed out anywhere; Sign out ends only the session on the current
// server. A codecast://server link arriving while signed in lands here, with
// its address in the form to check.
import { useEffect, useState } from 'react';
import { TouchableOpacity, View as RNView } from 'react-native';
import { Stack } from 'expo-router';
import { SettingsScroll } from '@/components/settings/SettingsUI';
import { ServerForm, type ServerFormStart } from '@/components/auth/ServerForm';
import { ServerList, useServerRows } from '@/components/auth/ServerList';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { styles } from '@/components/auth/serverStyles';
import { CONVEX_URL } from '@/lib/convex';
import { storedAccessHeaders } from '@/lib/accessHeadersConfig';
import { storedCertDraft } from '@/lib/clientCertConfig';
import { setPendingServerLink, usePendingServerLink } from '@/lib/pendingServerLink';
import { useAuth } from '@/lib/auth';
import { hostOf } from '@/lib/serverUrl';
import { appAlert } from '@/lib/popups';

export default function ServersScreen() {
  useTheme();
  const { signOut } = useAuth();
  const pending = usePendingServerLink();
  const [form, setForm] = useState<ServerFormStart | null>(null);
  const { rows, refresh } = useServerRows();

  useEffect(() => {
    if (!pending) return;
    setForm({ input: pending, rows: [], savedFor: null });
    setPendingServerLink(null);
  }, [pending]);

  const edit = () => setForm({
    input: CONVEX_URL,
    rows: storedAccessHeaders(CONVEX_URL).map((h) => ({ name: h.name, value: '', saved: h.value })),
    savedFor: CONVEX_URL,
    cert: storedCertDraft(CONVEX_URL),
  });
  const confirmSignOut = () =>
    appAlert(`Sign out of ${hostOf(CONVEX_URL)}?`, 'Your other servers stay signed in.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign Out', style: 'destructive', onPress: () => void signOut().catch(() => {}) },
    ]);

  return (
    <>
      <Stack.Screen options={{ title: 'Servers' }} />
      <SettingsScroll>
        {form ? (
          <ServerForm start={form} onClose={() => setForm(null)} />
        ) : (
          <>
            <ServerList rows={rows} refresh={refresh} onEdit={edit} onSignOut={confirmSignOut} />
            <RNView style={styles.row}>
              <TouchableOpacity onPress={() => setForm({ input: '', rows: [], savedFor: null })} hitSlop={8}>
                <Text style={styles.link}>Add server</Text>
              </TouchableOpacity>
            </RNView>
          </>
        )}
      </SettingsScroll>
    </>
  );
}
