// The servers this phone knows: which one the app is on, which hold a session,
// and a tap to switch to another. A switch restarts the app on that server and
// signs nothing out. Used by the sign-in screen and Settings › Servers.

import { useCallback, useState } from 'react';
import { TouchableOpacity, View } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { Text } from '@/components/Themed';
import { useTheme } from '@/constants/Theme';
import { BOOT_SERVER, DEFAULT_CONVEX_URL, readServerList } from '@/lib/serverConfig';
import { buildServerRows, canForget, type ServerRow } from '@/lib/serverRows';
import { removeServer, switchServer } from '@/lib/serverSwitch';
import { appAlert } from '@/lib/popups';
import { styles } from './serverStyles';

/** The rows now; `refresh` re-reads them after the list changed. */
export function useServerRows(): { rows: ServerRow[]; refresh: () => void } {
  const [, bump] = useState(0);
  const refresh = useCallback(() => bump((n) => n + 1), []);
  const rows = buildServerRows(readServerList(), DEFAULT_CONVEX_URL, BOOT_SERVER.convexUrl, (key) => SecureStore.getItem(key));
  return { rows, refresh };
}

export function ServerList({ rows, refresh, onEdit, onSignOut }: {
  rows: ServerRow[];
  refresh: () => void;
  /** Edit the active custom server's address and headers. */
  onEdit: () => void;
  /** Sign out of the active server, when the screen offers it. */
  onSignOut?: () => void;
}) {
  useTheme();
  const forget = (row: ServerRow) =>
    appAlert(`Remove ${row.host}?`, 'It leaves the list. Add it again to use it.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Remove', style: 'destructive', onPress: () => { void removeServer(row.url).then(refresh); } },
    ]);

  return (
    <View style={styles.list}>
      {rows.map((row, i) => (
        <TouchableOpacity
          key={row.url}
          style={[styles.listRow, i > 0 && { borderTopWidth: 1, borderTopColor: 'rgba(128,128,128,0.25)' }]}
          disabled={row.active}
          onPress={() => void switchServer(row.isDefault ? null : row.url, row.webOrigin)}
          accessibilityRole="button"
          accessibilityLabel={row.active ? `${row.host}, current server` : `Switch to ${row.host}`}
        >
          <View style={styles.listText}>
            <Text style={styles.listHost} numberOfLines={1}>{row.host}</Text>
            <Text style={styles.listState}>{row.signedIn ? 'Signed in' : 'Signed out'}</Text>
          </View>
          {row.active ? (
            <>
              <Text style={styles.listActive}>Current</Text>
              {!row.isDefault && (
                <TouchableOpacity onPress={onEdit} hitSlop={8} accessibilityLabel="Edit server and access headers">
                  <Text style={styles.link}>Edit</Text>
                </TouchableOpacity>
              )}
              {onSignOut && row.signedIn && (
                <TouchableOpacity onPress={onSignOut} hitSlop={8} accessibilityLabel={`Sign out of ${row.host}`}>
                  <Text style={styles.link}>Sign out</Text>
                </TouchableOpacity>
              )}
            </>
          ) : canForget(row) ? (
            <TouchableOpacity onPress={() => forget(row)} hitSlop={8} accessibilityLabel={`Remove ${row.host}`}>
              <Text style={styles.link}>Remove</Text>
            </TouchableOpacity>
          ) : null}
        </TouchableOpacity>
      ))}
    </View>
  );
}
