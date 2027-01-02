// The task a change is for: it opens the task, and a press beside it names another (components/changes/TaskPicker). A
// task the reader may not see is said to exist and nothing else (docs/architecture/changes.md CH14).
import { useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@/components/glyphs/Feather';
import { isPrivateLink } from '@codecast/shared/contracts/codeChange';
import { useT } from '@codecast/web/hooks/useI18n';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';
import { EntityKindIcon } from '@/components/marks';
import { TaskPicker } from './TaskPicker';
import { refused } from './refused';

/** A 36pt row in a block of them, touched as 44. */
const SLOP = { top: 4, bottom: 4 };

type Named = { short_id: string; title?: string };

/** The task to name: the change's own word for it, else, linked a moment ago or not read yet, the one the store holds. */
function useNamedTask(change: CodeChangeView): Named | 'private' | null {
  const held = useInboxStore((s) => (change.task_id ? (s.tasks as unknown as Record<string, Partial<Named> | undefined>)[change.task_id] : undefined));
  if (change.task) return isPrivateLink(change.task) ? 'private' : change.task;
  return held?.short_id ? { short_id: held.short_id, title: held.title } : null;
}

export function ChangeTaskRow({ change }: { change: CodeChangeView }) {
  const Theme = useTheme();
  const t = useT();
  const router = useRouter();
  const [picking, setPicking] = useState(false);
  const task = useNamedTask(change);
  const link = (to: string | null) => { useInboxStore.getState().linkCodeChangeTask(change.short_id, to).catch(refused); };
  const picker = picking ? <TaskPicker change={change} onPick={link} onClose={() => setPicking(false)} /> : null;
  if (!change.task_id) {
    return (
      <>
        <TouchableOpacity style={styles.link} onPress={() => setPicking(true)} hitSlop={SLOP} activeOpacity={0.6} accessibilityRole="button" testID="change-task-link">
          <EntityKindIcon type="task" size={14} color={Theme.textMuted} />
          <RNText style={styles.linkText}>{t('Link a task')}</RNText>
        </TouchableOpacity>
        {picker}
      </>
    );
  }
  const open = task && task !== 'private' ? task : null;
  const body = (
    <>
      <EntityKindIcon type="task" size={14} color={Theme.textMuted} />
      <RNText style={styles.title} numberOfLines={2}>
        {open ? <><RNText style={styles.id}>{open.short_id}</RNText>{open.title && open.title !== change.title ? `  ${open.title}` : ''}</> : task === 'private' ? t('a private task') : t('a task')}
      </RNText>
    </>
  );
  return (
    <RNView style={styles.row} testID="change-task">
      {open
        ? <TouchableOpacity style={styles.main} onPress={() => router.push(`/task/${open.short_id}` as never)} hitSlop={SLOP} activeOpacity={0.6} accessibilityRole="link" testID="change-task-open">{body}</TouchableOpacity>
        : <RNView style={styles.main}>{body}</RNView>}
      <TouchableOpacity style={styles.edit} onPress={() => setPicking(true)} hitSlop={SLOP} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={t('Change the task')} testID="change-task-edit">
        <Feather name="edit-2" size={14} color={Theme.textMuted} />
      </TouchableOpacity>
      {picker}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  main: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36, paddingVertical: 4 },
  title: { flex: 1, fontSize: 14, lineHeight: 19, color: Theme.text },
  id: { ...codeFont, fontSize: 12.5, color: Theme.textMuted },
  edit: { width: 44, height: 36, alignItems: 'center', justifyContent: 'center', marginRight: -Spacing.md },
  link: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 36, alignSelf: 'flex-start' },
  linkText: { fontSize: 14, color: Theme.textMuted },
}));
