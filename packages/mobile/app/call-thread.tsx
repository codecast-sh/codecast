// The huddle's thread on its own screen, for a link that names it (a
// notification, a deep link). On the call screen itself the thread opens as
// a sheet under the faces (app/call.tsx); both draw components/calls/CallThread.
import { KeyboardAvoidingView, Platform, Pressable, StyleSheet, View as RNView } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { CallThread } from '@/components/calls/CallThread';
import { useCallThreadUnread } from '@/components/calls/useCallThreadUnread';

export default function CallThreadScreen() {
  const Theme = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { room } = useLocalSearchParams<{ room: string }>();
  const roomKey = room ?? null;
  const { rows } = useCallThreadUnread(roomKey, true);

  return (
    <RNView style={[styles.root, { paddingTop: insets.top }]}>
      <RNView style={styles.header}>
        <Pressable onPress={() => router.back()} hitSlop={8} style={({ pressed }) => [styles.back, pressed && styles.pressed]} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="chevron-back" size={20} color={Theme.text} />
          <Text style={styles.headerTitle}>Thread</Text>
        </Pressable>
      </RNView>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        {roomKey && <CallThread roomKey={roomKey} rows={rows} />}
      </KeyboardAvoidingView>
    </RNView>
  );
}

const styles = themedStyles((Theme) => ({
  root: { flex: 1, backgroundColor: Theme.bg },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: Spacing.sm, paddingVertical: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.border },
  back: { flexDirection: 'row', alignItems: 'center', gap: 2, minHeight: 44, paddingRight: 8 },
  headerTitle: { fontSize: 15, fontWeight: '600', color: Theme.text },
  pressed: { opacity: 0.6 },
}));
