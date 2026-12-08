// The call screen's thread button: opens the huddle's thread on its own
// native screen (app/call-thread), over the call, which keeps running. It
// carries what the web stage's thread button does: how many lines landed
// unread, and the green dot while the room is being transcribed (with a
// globe when the words reach the call's public link).
import { Pressable, StyleSheet, View } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { api } from '@codecast/convex/convex/_generated/api';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { markRoomThreadSeen, unreadArrivals, useRoomThreadSeen } from '@codecast/web/lib/calls/roomThreadSeen';
import type { ThreadRow } from '@codecast/web/components/calls/roomThreadModel';
import { TRANSCRIPT_SHARED_WORDS } from '@codecast/web/lib/calls/roomRecordingEnd';
import { Text } from '@/components/Themed';
// The call stage is always dark (app/call.tsx pins the same palette).
import { SolarizedLight as Theme } from '@/constants/Theme';
import { LivePulse } from '@/components/calls/LiveRooms';

export function callThreadRoute(roomKey: string): { pathname: '/call-thread'; params: { room: string } } {
  return { pathname: '/call-thread', params: { room: roomKey } };
}

export function CallThreadButton({ roomKey, transcribing }: { roomKey: string | null; transcribing: { on: boolean; public: boolean } }) {
  const router = useRouter();
  const rows = useQueryNoThrow(api.callChat.list, roomKey ? { room_key: roomKey } : 'skip').data as ThreadRow[] | null | undefined;
  const seen = useRoomThreadSeen(roomKey);
  // A room seen for the first time starts from what is already there: the
  // backlog of a room you walk into is never "new".
  useWatchEffect(() => {
    if (roomKey && rows) markRoomThreadSeen(roomKey, rows, false);
  }, [roomKey, rows]);
  if (!roomKey) return null;
  const unread = unreadArrivals(rows, seen).length;
  const label =
    (unread > 0 ? `Open the thread, ${unread} new line${unread === 1 ? '' : 's'}` : 'Open the thread') +
    (transcribing.on ? `. This call is being transcribed.${transcribing.public ? ` ${TRANSCRIPT_SHARED_WORDS}` : ''}` : '');
  return (
    <Pressable
      onPress={() => router.push(callThreadRoute(roomKey) as any)}
      hitSlop={6}
      style={({ pressed }) => [styles.btn, pressed && styles.pressed]}
      accessibilityRole="button"
      accessibilityLabel={label}
    >
      {transcribing.on ? <LivePulse color={Theme.green} size={5} /> : <Ionicons name="chatbubble-outline" size={14} color={Theme.bgAlt} />}
      <Text style={[styles.text, transcribing.on && { color: Theme.green }]}>thread</Text>
      {transcribing.public && <Ionicons name="globe-outline" size={10} color={Theme.green} />}
      {unread > 0 && (
        <View style={styles.badge}>
          <Text style={styles.badgeText}>{unread > 9 ? '9+' : unread}</Text>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  btn: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44, paddingHorizontal: 8 },
  text: { fontSize: 12, color: Theme.bgAlt, opacity: 0.85 },
  badge: { minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, backgroundColor: Theme.cyan, alignItems: 'center', justifyContent: 'center' },
  badgeText: { fontSize: 10, color: '#002b36', fontWeight: '600' },
  pressed: { opacity: 0.6 },
});
