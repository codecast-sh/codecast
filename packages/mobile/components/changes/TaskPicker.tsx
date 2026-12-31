// The sheet that names the task a change is for: the tasks of the change's own workspace, the open and the latest
// first, narrowed as the reader types their words or an id. An id the phone does not hold can be linked as typed.
import { useMemo, useState } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, useWindowDimensions } from 'react-native';
import Feather from '@/components/glyphs/Feather';
import { useT } from '@codecast/web/hooks/useI18n';
import type { CodeChangeView } from '@codecast/web/lib/changes/record';
import { matchScore } from '@codecast/web/lib/mentionRanking';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText, TextInput } from '@/components/Themed';
import { BottomSheet } from '@/components/BottomSheet';
import { EntityKindIcon, TaskStatusMark } from '@/components/marks';
import { themedStyles, useTheme } from '@/constants/Theme';
import { codeFont } from '@/constants/fonts';

const SHOWN = 40;
const TASK_ID = /^ct-\d+$/i;
type Held = { _id: string; short_id?: string; title?: string; status?: string; workspace?: string; updated_at?: number };
const over = (x: Held) => x.status === 'done' || x.status === 'dropped';

/** The tasks a query leaves, best match first; with none typed, the open ones, the latest first. */
export function tasksFor(all: ReadonlyArray<Held>, change: Pick<CodeChangeView, 'workspace' | 'task_id'>, query: string): Held[] {
  const q = query.trim();
  return all
    .filter((x) => x.workspace === change.workspace && x._id !== change.task_id && x.short_id && (q || !over(x)))
    .map((x) => ({ x, score: q ? Math.min(matchScore(x.short_id!, q), matchScore(x.title ?? '', q)) : 0 }))
    .filter((r) => r.score !== Infinity)
    .sort((a, b) => a.score - b.score || Number(over(a.x)) - Number(over(b.x)) || (b.x.updated_at ?? 0) - (a.x.updated_at ?? 0))
    .slice(0, SHOWN)
    .map((r) => r.x);
}

export function TaskPicker({ change, onPick, onClose }: { change: CodeChangeView; onPick: (task: string | null) => void; onClose: () => void }) {
  const Theme = useTheme();
  const t = useT();
  const { height } = useWindowDimensions();
  const [query, setQuery] = useState('');
  // Read as the sheet opens and at each key, so a busy task list never redraws the rows under a finger.
  const tasks = useMemo(() => tasksFor(Object.values(useInboxStore.getState().tasks as unknown as Record<string, Held>), change, query), [change, query]);
  const id = query.trim().toLowerCase();
  const typed = TASK_ID.test(id) && !tasks.some((x) => x.short_id === id) ? id : null;
  const pick = (task: string | null) => { onClose(); onPick(task); };
  return (
    <BottomSheet visible onClose={onClose}>
      <TextInput style={styles.input} value={query} onChangeText={setQuery} placeholder={t('Find a task')} placeholderTextColor={Theme.textMuted0} accessibilityLabel={t('Find a task')} autoCapitalize="none" autoCorrect={false} testID="task-picker-input" />
      <ScrollView style={{ height: height * 0.45 }} keyboardShouldPersistTaps="handled" testID="task-picker-list">
        {change.task_id && !query.trim() ? (
          <TouchableOpacity style={styles.row} onPress={() => pick(null)} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={t('No task')} testID="task-picker-none">
            <Feather name="x" size={14} color={Theme.textMuted} />
            <RNText style={styles.title}>{t('No task')}</RNText>
          </TouchableOpacity>
        ) : null}
        {typed ? (
          <TouchableOpacity style={styles.row} onPress={() => pick(typed)} activeOpacity={0.6} accessibilityRole="button" testID="task-picker-typed">
            <EntityKindIcon type="task" size={14} color={Theme.textMuted} />
            <RNText style={styles.title}>{t('Link {id}', { id: typed })}</RNText>
          </TouchableOpacity>
        ) : null}
        {tasks.map((x) => (
          <TouchableOpacity key={x._id} style={styles.row} onPress={() => pick(x._id)} activeOpacity={0.6} accessibilityRole="button" testID={`task-picker-${x.short_id}`}>
            <TaskStatusMark status={x.status ?? 'open'} size={14} />
            <RNText style={styles.title} numberOfLines={2}>{x.title || x.short_id}</RNText>
            <RNText style={styles.id}>{x.short_id}</RNText>
          </TouchableOpacity>
        ))}
        {!tasks.length && !typed ? <RNText style={styles.none} testID="task-picker-empty">{query.trim() ? t('No tasks match') : t('No open tasks here')}</RNText> : null}
      </ScrollView>
    </BottomSheet>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  input: { fontSize: 16, color: Theme.text, minHeight: 44, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1, borderColor: Theme.borderLight, backgroundColor: Theme.bg, marginBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingVertical: 8 },
  title: { flex: 1, fontSize: 14.5, lineHeight: 19, color: Theme.text },
  id: { ...codeFont, fontSize: 12, color: Theme.textMuted },
  none: { fontSize: 13.5, color: Theme.textMuted, paddingVertical: 14 },
}));
