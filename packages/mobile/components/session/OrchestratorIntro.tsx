// The new-session sheet's heading when it starts a priority's orchestrator: whose it is, who sees it and what it runs on.
import { StyleSheet, View } from 'react-native';
import { lookup } from '@codecast/web/lib/liveEntities';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text } from '@/components/Themed';
import { themedStyles } from '@/constants/Theme';

export { PRIORITY_SESSION_MODEL } from '@codecast/shared/contracts/prioritySessionBrief';

export function OrchestratorIntro({ priority }: { priority: string }) {
  const title = useInboxStore((s) => (lookup(s.priorities, priority) ?? lookup(s.priorityDetails, priority)?.base)?.title as string | undefined);
  return (
    <View testID="orchestrator-intro">
      <Text style={styles.title}>{`Orchestrator for ${title ?? priority}`}</Text>
      <Text style={styles.hint}>Only you see it · Claude Opus</Text>
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  title: { fontSize: 16, lineHeight: 22, fontWeight: '600', color: Theme.text },
  hint: { fontSize: 12, color: Theme.textMuted0, lineHeight: 16 },
}));
