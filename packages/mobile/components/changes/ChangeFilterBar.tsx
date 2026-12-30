// The changes list's filters (docs/architecture/changes.md CH13): the reader's own, one repository, one task, each a
// chip that shows what it is set to, and a cross that lets them all go. The web's filter bar with the phone's sheets.
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import FontAwesome from '@/components/glyphs/FontAwesome';
import Feather from '@/components/glyphs/Feather';
import type { ChangeList } from '@codecast/web/hooks/useChangeList';
import { useT } from '@codecast/web/hooks/useI18n';
import { NO_FILTERS, filtering, type ChangeListFilters } from '@codecast/web/lib/changes/listGroups';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { showActionSheet } from '@/lib/popups';

function Chip({ icon, label, on, picks, onPress, name, testID }: { icon: React.ComponentProps<typeof Feather>['name']; label: string; on: boolean; /** It opens a sheet to pick from. */ picks?: boolean; onPress: () => void; name: string; testID: string }) {
  const Theme = useTheme();
  const tint = on ? Theme.blue : Theme.textMuted;
  return (
    <TouchableOpacity
      style={[styles.chip, on && { borderColor: Theme.blue + '66', backgroundColor: Theme.blue + '14' }]}
      onPress={onPress}
      activeOpacity={0.6}
      hitSlop={{ top: 6, bottom: 6 }}
      accessibilityRole="button"
      accessibilityLabel={name}
      accessibilityState={{ selected: on }}
      testID={testID}
    >
      <Feather name={icon} size={12} color={tint} />
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.chipText, { color: tint }]} numberOfLines={1}>{label}</RNText>
      {picks ? <FontAwesome name="angle-down" size={12} color={tint} /> : null}
    </TouchableOpacity>
  );
}

export function ChangeFilterBar({ filters, onChange, list }: { filters: ChangeListFilters; onChange: (next: ChangeListFilters) => void; list: Pick<ChangeList, 'repositories' | 'tasks' | 'personal'> }) {
  const Theme = useTheme();
  const t = useT();
  // The picked one is a choice though no row names it.
  const repositories = filters.repository && !list.repositories.includes(filters.repository) ? [filters.repository, ...list.repositories] : list.repositories;
  const pickRepository = () => showActionSheet(t('Repository'), [
    { label: t('All repositories'), selected: !filters.repository, onPress: () => onChange({ ...filters, repository: null }) },
    ...repositories.map((r) => ({ label: r, selected: r === filters.repository, onPress: () => onChange({ ...filters, repository: r }) })),
  ]);
  const pickTask = () => showActionSheet(t('Task'), [
    { label: t('All tasks'), selected: !filters.task, onPress: () => onChange({ ...filters, task: null }) },
    ...list.tasks.map((x) => ({ label: x.title || x.short_id!, detail: x.title ? x.short_id! : undefined, selected: x.short_id === filters.task, onPress: () => onChange({ ...filters, task: x.short_id }) })),
  ]);
  const chips = [
    list.personal ? null : <Chip key="mine" icon="user" label={t('Mine')} name={t('Mine')} on={filters.mine} onPress={() => onChange({ ...filters, mine: !filters.mine })} testID="changes-mine" />,
    repositories.length > 1 || filters.repository ? <Chip key="repo" icon="book" label={filters.repository?.split('/').pop() ?? t('Repository')} name={filters.repository ? `${t('Repository')}: ${filters.repository}` : t('Repository')} on={!!filters.repository} picks onPress={pickRepository} testID="changes-repository" /> : null,
    list.tasks.length || filters.task ? <Chip key="task" icon="check-square" label={filters.task ?? t('Task')} name={filters.task ? `${t('Task')}: ${filters.task}` : t('Task')} on={!!filters.task} picks onPress={pickTask} testID="changes-task" /> : null,
  ].filter(Boolean);
  if (!chips.length) return null;
  return (
    <RNView style={styles.bar} testID="changes-filters">
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>{chips}</ScrollView>
      {filtering(filters) ? (
        <TouchableOpacity style={styles.clear} onPress={() => onChange(NO_FILTERS)} accessibilityRole="button" accessibilityLabel={t('Clear filters')} testID="changes-clear"><Feather name="x" size={16} color={Theme.textMuted} /></TouchableOpacity>
      ) : null}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // As tall with the cross as without, so the list keeps its place when a filter goes on.
  bar: { flexDirection: 'row', alignItems: 'center', minHeight: 44 + Spacing.xs, paddingBottom: Spacing.xs },
  chips: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: Spacing.lg },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32, maxWidth: 200, paddingHorizontal: 12, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight, backgroundColor: Theme.bg },
  chipText: { fontSize: 13, fontWeight: '500', flexShrink: 1 },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
}));
