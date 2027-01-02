// The sign-in screen's server choice: the servers this phone knows (a tap
// switches to one, signing nothing out), and "Add server" for a self-hosted
// one. The form itself is ServerForm. A codecast://server link fills it only
// once this screen really is signed out: while authenticated, RealAuthGate is
// about to replace this route and lib/serverSwitch opens Settings › Servers,
// so the pending link must survive both that unmount and the next login
// screen's mount.

import { useEffect, useState } from 'react';
import { TouchableOpacity, View } from 'react-native';
import { useAuth } from '@/lib/auth';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { CONVEX_URL, IS_CUSTOM_SERVER } from '@/lib/convex';
import { setPendingServerLink, usePendingServerLink } from '@/lib/pendingServerLink';
import { storedAccessHeaders } from '@/lib/accessHeadersConfig';
import { storedCertDraft } from '@/lib/clientCertConfig';
import { ServerForm, type ServerFormStart } from '@/components/auth/ServerForm';
import { ServerList, useServerRows } from '@/components/auth/ServerList';
import { styles } from './serverStyles';

export function ServerSwitch() {
  useTheme();
  const { isAuthenticated, isLoading } = useAuth();
  const pending = usePendingServerLink();
  const [form, setForm] = useState<ServerFormStart | null>(null);
  const { rows, refresh } = useServerRows();

  useEffect(() => {
    if (!pending || isLoading || isAuthenticated) return;
    setForm({ input: pending, rows: [], savedFor: null });
    setPendingServerLink(null);
  }, [pending, isAuthenticated, isLoading]);

  // Edit the current server: its address and saved header names, values hidden.
  const edit = () => setForm({
    input: CONVEX_URL,
    rows: storedAccessHeaders(CONVEX_URL).map((h) => ({ name: h.name, value: '', saved: h.value })),
    savedFor: CONVEX_URL,
    cert: storedCertDraft(CONVEX_URL),
  });

  if (form) return <ServerForm start={form} onClose={() => setForm(null)} />;

  const add = () => setForm({ input: '', rows: [], savedFor: null });
  // Nothing but the build's own server: the way in is one quiet link.
  if (rows.length === 1 && !IS_CUSTOM_SERVER) {
    return (
      <View style={styles.row}>
        <TouchableOpacity onPress={add} hitSlop={8}>
          <Text style={styles.mutedLink}>Use another server</Text>
        </TouchableOpacity>
      </View>
    );
  }
  return (
    <>
      <ServerList rows={rows} refresh={refresh} onEdit={edit} />
      <View style={styles.row}>
        <TouchableOpacity onPress={add} hitSlop={8}>
          <Text style={styles.mutedLink}>Add server</Text>
        </TouchableOpacity>
      </View>
    </>
  );
}
