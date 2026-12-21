// The priority a task serves, under its title on the task screen, as web's
// task header leads with it (app/tasks/[id]/TaskHead PriorityFact): its pill,
// with the owner, rank and title. The priority is found by web's
// lib/taskPriorityLink from the priorities list, which this line keeps fresh
// while the screen is open (the phone otherwise polls it only for the inbox's
// Priority sort). The whole 44pt line opens it: the pill alone is one text
// line tall.
import { StyleSheet, TouchableOpacity } from 'react-native';
import { useRouter } from 'expo-router';
import { Spacing } from '@/constants/Theme';
import { EntityPill } from '@/components/EntityPill';
import { appForeground } from '@/hooks/useInboxPriorityView';
import { usePollPriorities } from '@codecast/web/hooks/usePriorityFeeds';
import { useTaskPriority } from '@codecast/web/hooks/useTaskPriority';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { prioritiesAnywhere } from '@codecast/web/store/priorityOrder';

export function TaskPriorityLine({ task }: { task: { short_id?: string; plan?: { short_id?: string } | null } }) {
  const router = useRouter();
  usePollPriorities(useInboxStore(prioritiesAnywhere), appForeground);
  const linked = useTaskPriority(task);
  if (!linked) return null;
  return (
    <TouchableOpacity
      style={styles.line}
      onPress={() => router.push(`/priority/${linked.short_id}` as never)}
      activeOpacity={0.6}
      accessibilityRole="link"
      accessibilityLabel={`Priority${linked.rank != null ? ` ${linked.rank}` : ''}: ${linked.title}`}
      testID="task-priority"
    >
      <EntityPill shortId={linked.short_id} type="priority" />
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  line: { flexDirection: 'row', alignItems: 'center', minHeight: 44, marginBottom: Spacing.xs },
});
