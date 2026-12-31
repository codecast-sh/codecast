// The way from a decision to the session that owns it, on the phone: one row
// that opens the session's own screen, where the person talks to it like any
// other conversation (the web's components/decisions/DecisionDiscussion.tsx).
import { StyleSheet, TouchableOpacity } from 'react-native';
import { useRouter } from 'expo-router';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useDecisionOwner } from '@codecast/web/hooks/useDecisionThread';

export function DecisionThread({ decisionId, conversationId }: { decisionId: string; conversationId?: string }) {
  useTheme();
  const router = useRouter();
  // The server names the owner (decisionOwner), which is not always the session that asked.
  const { ready, owner } = useDecisionOwner(decisionId);
  const sessionId = owner?.conversation_id ?? (ready ? '' : conversationId ?? '');
  const title = useInboxStore((s) => (s.sessions[sessionId] as { title?: string } | undefined)?.title);
  // A priority card is its person's alone and names no session to talk to.
  const priorityCard = useInboxStore((s) => !!(s.sessionDecisions[decisionId] as { priority_card?: unknown } | undefined)?.priority_card);
  if (!sessionId || priorityCard) return null;
  const name = owner?.name || title || 'the session that asked';
  return (
    <TouchableOpacity style={styles.row} activeOpacity={0.6} onPress={() => router.push(`/session/${sessionId}` as never)} accessibilityRole="link" testID="decision-open-session">
      <Text style={styles.label} numberOfLines={1}>Open {name}</Text>
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { marginTop: Spacing.lg, paddingVertical: Spacing.sm },
  label: { fontSize: 14, fontWeight: '600', color: Theme.blue },
}));
