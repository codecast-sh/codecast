// The phone's counterpart of the web transcript's earlier-sessions row: a
// role's standing session starts a fresh transcript at each new seat, so its
// top links the sessions that held the role before.
import { Pressable, View } from 'react-native';
import { router } from 'expo-router';
import { api } from '@codecast/convex/convex/_generated/api';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { roleSeatDates, roleSeatSize } from '@codecast/web/lib/roleSeatLabel';
import { Text } from '@/components/Themed';
import { Theme } from '@/constants/Theme';

export function PreviousRoleSeats({ conversationId, isSeat }: { conversationId: string; isSeat: boolean }) {
  const result = useQueryNoThrow(api.orgChanges.previousSeats, isSeat ? { conversation_id: conversationId } : 'skip').data;
  if (!result || result.seats.length === 0) return null;
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, paddingHorizontal: 16, paddingVertical: 8 }}>
      <Text style={{ fontSize: 11, color: Theme.textDim }}>Earlier {result.role_name} sessions</Text>
      {result.seats.map((s) => (
        <Pressable
          key={s.conversation_id}
          onPress={() => router.push(`/session/${s.conversation_id}` as any)}
          style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 6, paddingVertical: 3, borderRadius: 4, borderWidth: 1, borderColor: Theme.border }}
        >
          <Text style={{ fontSize: 11, color: Theme.cyan }}>{roleSeatDates(s)}</Text>
          {roleSeatSize(s) && <Text style={{ fontSize: 11, color: Theme.textDim }}>{roleSeatSize(s)}</Text>}
        </Pressable>
      ))}
    </View>
  );
}
