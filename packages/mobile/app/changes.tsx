// The workspace's code changes on the phone (docs/architecture/changes.md CH13), the twin of the web's /changes: one list
// of every change, with a record or worked out from a branch, a pull request or a commit, grouped by who acts next, then
// what shipped and what closed. Its rows, groups, filters and feeders are the web's (web hooks/useChangeList); Shipped and
// Closed go on into the records once every row held is drawn. Reached from the ☰, and from any /changes link.
import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, SectionList, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import FontAwesome from '@/components/glyphs/FontAwesome';
import Feather from '@/components/glyphs/Feather';
import { ChangeListFeeds } from '@codecast/web/components/changes/ChangeListFeeds';
import { useChangeList, type ChangeList } from '@codecast/web/hooks/useChangeList';
import { useChangeListReads } from '@codecast/web/hooks/useChangeListReads';
import type { RepoChange } from '@codecast/web/hooks/useChangesOf';
import { retryFailedQueries } from '@codecast/web/hooks/useQueryNoThrow';
import { useOlderChanges } from '@codecast/web/hooks/useOlderChanges';
import { useT } from '@codecast/web/hooks/useI18n';
import { useStays } from '@codecast/web/hooks/useStays';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { NO_FILTERS, effectiveFilters, filtering, filtersPage, saidCount, type ChangeListFilters, type ChangeListGroupId } from '@codecast/web/lib/changes/listGroups';
import { activeWorkspaceKeyOf } from '@codecast/web/lib/workspaceScope';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { changeColor } from '@/lib/changeColor';
import { ChangeFilterBar } from '@/components/changes/ChangeFilterBar';
import { ListedChangeRow } from '@/components/changes/ChangeObjectRow';
import { EntityKindIcon } from '@/components/marks';
import { Reading } from '@/components/changes/Reading';
import { TargetStrip } from '@/components/changes/TargetStrip';
import { ScreenHeader } from '@/components/nav/ScreenHeader';
import { objectStyles } from '@/components/objects/ObjectParts';
import { addressFilters, decodeListFilters, encodeListFilters } from '@/lib/changeScreen';

/** Rows a group opens with, and adds on each press. */
const SLICE = 25;

/** The groups still on their way: what the title counts, so the number stands while older ones are paged in. */
const OPEN: ReadonlySet<ChangeListGroupId> = new Set(['you', 'deploy', 'land', 'check', 'work']);

type PageFilters = { page_filters?: Record<string, string> };

/**
 * The filters the list opens with: the address's when it names any, else the ones this person last chose in this
 * workspace, here or on the web. A switch of workspace leaves the address's and the picked ones behind: they name the
 * other one's repositories and tasks.
 */
function useListFilters(): [ChangeListFilters, (next: ChangeListFilters) => void] {
  const workspace = useInboxStore(activeWorkspaceKeyOf) as string | null;
  const page = filtersPage(workspace);
  const { mine, repo, task } = useLocalSearchParams<{ mine?: string; repo?: string; task?: string }>();
  const saved = useInboxStore((s) => (s.clientState.ui as PageFilters | undefined)?.page_filters?.[page]);
  const [picked, setPicked] = useState<{ page: string; filters: ChangeListFilters } | null>(null);
  // The workspace the address was opened in: known a moment after the screen is, and that is no switch.
  const [of, setOf] = useState(workspace);
  if (!of && workspace) setOf(workspace);
  const left = !!of && !!workspace && of !== workspace;
  const own = picked?.page === page ? picked.filters : null;
  const chosen = useMemo(() => own ?? (left ? null : addressFilters({ mine, repo, task })) ?? decodeListFilters(saved), [own, left, mine, repo, task, saved]);
  const set = useCallback((next: ChangeListFilters) => {
    setPicked({ page, filters: next });
    const s = useInboxStore.getState();
    const all = (s.clientState.ui as PageFilters | undefined)?.page_filters ?? {};
    s.updateClientUI({ page_filters: { ...all, [page]: encodeListFilters(next) } } as Parameters<typeof s.updateClientUI>[0]);
  }, [page]);
  return [useMemo(() => effectiveFilters(chosen, !!workspace?.startsWith('user:')), [chosen, workspace]), set];
}

export default function ChangesScreen() {
  // A second try is a fresh read of everything: the screen's reads mount again.
  const [tries, setTries] = useState(0);
  const [filters, setFilters] = useListFilters();
  return <Changes key={tries} filters={filters} onFilters={setFilters} retry={() => setTries((n) => n + 1)} />;
}

function Changes({ filters, onFilters, retry }: { filters: ChangeListFilters; onFilters: (next: ChangeListFilters) => void; retry: () => void }) {
  const Theme = useTheme();
  const t = useT();
  const reads = useChangeListReads();
  const list = useChangeList(filters, reads);
  const narrowed = filtering(filters);
  const lost = list.failed || list.partial;
  const sure = useStays(!list.total && list.answered);
  let body;
  if (list.total) body = <Groups key={`${filters.mine}|${filters.repository}|${filters.task}`} list={list} filters={filters} onClear={() => onFilters(NO_FILTERS)} />;
  else if (!sure) body = <RNView style={styles.center} testID="changes-loading"><Reading middle /></RNView>;
  else {
    body = (
      <RNView style={styles.center} testID={lost ? 'changes-error' : 'changes-empty'}>
        {lost ? <Feather name="alert-triangle" size={26} color={Theme.textMuted0} /> : <EntityKindIcon type="change" size={26} color={Theme.textMuted0} />}
        <RNText style={styles.centerText}>{lost ? t("Changes can't be read right now") : t('No changes yet')}</RNText>
        {lost ? <Verb label={t('Try again')} onPress={retry} testID="changes-retry" /> : null}
      </RNView>
    );
  }
  return (
    <RNView style={objectStyles.container}>
      <ScreenHeader leading="back" title={t('Changes')} count={list.groups.reduce((n, g) => n + (OPEN.has(g.id) ? saidCount(g, list.reading) : 0), 0)} right={list.total && !list.answered ? <ActivityIndicator size="small" color={Theme.textMuted} accessibilityLabel={t('Loading')} testID="changes-more-coming" /> : null} testID="changes-header">
        {list.total || narrowed ? <ChangeFilterBar filters={filters} onChange={onFilters} list={list} /> : null}
      </ScreenHeader>
      {/* The one way to the targets, so it stands whatever became of the changes. With changes it scrolls with them. */}
      {list.total ? null : <RNView><TargetStrip tiles={list.tiles} opens={!list.personal} /></RNView>}
      {body}
      <ChangeListFeeds feeds={list.feeds} report={reads.report} />
    </RNView>
  );
}

function Verb({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return <TouchableOpacity onPress={onPress} style={styles.verb} accessibilityRole="button" testID={testID}><RNText style={styles.verbText}>{label}</RNText></TouchableOpacity>;
}

type Group = ChangeList['groups'][number];
type Older = ReturnType<typeof useOlderChanges>;
type Shown = { group: Group; open: boolean; count: string | null; data: RepoChange[]; hidden: number; older: Older | null };

/** Shipped and Closed: the held rows, then the records behind them. Null for one with nothing to show or read, unless the reader opened it: that one stays, and says none. */
function pastOf(group: Group, older: Older, open: boolean, pressed: boolean, limit: number, list: ChangeList, whole: boolean): (Shown & { asks: boolean }) | null {
  const held = group.changes.length;
  // A server without the records has nothing older to give.
  const ended = older.done || whole || list.failed;
  if (!held && !pressed && (ended || !list.ready)) return null;
  return {
    group, open, count: held ? `${held}${ended ? '' : '+'}` : ended ? '0' : null, data: open ? group.changes.slice(0, limit) : [],
    hidden: Math.max(0, held - limit), older: ended ? null : older,
    // Opened with nothing held, it asks at once rather than open on nothing.
    asks: open && !held && !older.failed,
  };
}

function Groups({ list, filters, onClear }: { list: ChangeList; filters: ChangeListFilters; onClear: () => void }) {
  const t = useT();
  const [folds, setFolds] = useState<Partial<Record<ChangeListGroupId, boolean>>>({});
  const [limits, setLimits] = useState<Partial<Record<ChangeListGroupId, number>>>({});
  const heldIn = (id: ChangeListGroupId) => list.groups.find((g) => g.id === id)?.changes.length ?? 0;
  const shipped = useOlderChanges('shipped', filters.repository, heldIn('shipped'));
  const closed = useOlderChanges('closed', filters.repository, heldIn('closed'));
  const isOpen = (g: Group) => folds[g.id] ?? !g.folded;
  const limitOf = (g: Group) => limits[g.id] ?? SLICE;
  // One task's changes are read whole, however long ago they ended.
  const whole = list.whole || !!filters.task;

  const asks: Record<'shipped' | 'closed', boolean> = { shipped: false, closed: false };
  const shown = list.groups.flatMap((group): Shown[] => {
    const open = isOpen(group);
    const limit = limitOf(group);
    if (group.id === 'shipped' || group.id === 'closed') {
      const past = pastOf(group, group.id === 'shipped' ? shipped : closed, open, folds[group.id] !== undefined, limit, list, whole);
      if (past) asks[group.id] = past.asks;
      return past ? [past] : [];
    }
    if (!group.changes.length) return [];
    const said = saidCount(group, list.reading);
    return [{ group, open, count: said ? String(said) : null, data: open ? group.changes.slice(0, limit) : [], hidden: Math.max(0, group.changes.length - limit), older: null }];
  });
  useWatchEffect(() => { if (asks.shipped) shipped.older(); }, [asks.shipped]); // eslint-disable-line react-hooks/exhaustive-deps -- asks once each time it opens empty
  useWatchEffect(() => { if (asks.closed) closed.older(); }, [asks.closed]); // eslint-disable-line react-hooks/exhaustive-deps -- as above

  // Until the older records it asks for answer, nothing says whether any match.
  const sure = useStays(!list.shown && list.answered && !asks.shipped && !asks.closed && !shipped.loading && !closed.loading);
  const looking = !list.shown && !sure;
  const untouched = looking && !Object.keys(folds).length;
  const several = list.repositories.length > 1 && !filters.repository;
  const more = (s: Shown) => {
    setLimits((l) => ({ ...l, [s.group.id]: limitOf(s.group) + SLICE }));
    if (!s.hidden) s.older?.older();
  };
  return (
    <SectionList
      sections={(untouched ? [] : shown).map((s) => ({ ...s, key: s.group.id }))}
      keyExtractor={(c) => c.key}
      renderItem={({ item }) => <ListedChangeRow change={item} task={filters.task ? null : list.people.taskOf(item)?.short_id ?? null} face={list.personal ? null : list.people.faceOf(item)} showRepository={several} reading={list.reading.has(item.key)} />}
      renderSectionHeader={({ section }) => <Heading shown={section} onPress={() => setFolds((f) => ({ ...f, [section.group.id]: !section.open }))} />}
      renderSectionFooter={({ section }) => (section.open && (section.hidden || section.older) ? <More shown={section} onPress={() => more(section)} /> : null)}
      ListHeaderComponent={
        <>
          <TargetStrip tiles={list.tiles} opens={!list.personal} />
          {list.failed || list.partial ? (
            <RNView style={styles.note} testID="changes-partial">
              <RNText style={styles.noteText} accessibilityRole="alert">{t("Some changes can't be read right now")}</RNText>
              <Verb label={t('Try again')} onPress={() => retryFailedQueries()} testID="changes-partial-retry" />
            </RNView>
          ) : null}
          {untouched ? <RNView testID="changes-looking"><Reading middle /></RNView> : !list.shown && !looking ? (
            <RNView style={styles.none} testID="changes-none-match">
              <RNText style={styles.centerText}>{t('No changes match')}</RNText>
              <Verb label={t('Clear filters')} onPress={onClear} testID="changes-none-clear" />
            </RNView>
          ) : null}
        </>
      }
      stickySectionHeadersEnabled={false}
      style={objectStyles.container}
      contentContainerStyle={styles.content}
      initialNumToRender={14}
      testID="changes-list"
    />
  );
}

/** A group's heading, which folds it: its tone, its name and how many it holds. */
function Heading({ shown, onPress }: { shown: Shown; onPress: () => void }) {
  const Theme = useTheme();
  const t = useT();
  const { group, open, count } = shown;
  const label = t(group.label);
  return (
    <TouchableOpacity style={styles.heading} onPress={onPress} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={count ? `${label}, ${count}` : label} accessibilityState={{ expanded: open }} testID={`changes-group-${group.id}`}>
      <RNView style={[styles.dot, { backgroundColor: changeColor(Theme, group.tone) }]} />
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.headingText}>{label}</RNText>
      {count ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.headingCount}>{count}</RNText> : null}
      <RNView style={styles.grow} />
      <FontAwesome name={open ? 'angle-up' : 'angle-down'} size={15} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

/** The rest of a group, a press away: the rows held first, then the older records. */
function More({ shown, onPress }: { shown: Shown; onPress: () => void }) {
  const Theme = useTheme();
  const t = useT();
  const { hidden, older, group } = shown;
  const busy = !hidden && !!older?.loading;
  const failed = !hidden && !!older?.failed;
  const name = failed ? t("Older changes can't be read right now. Try again") : hidden ? t('{count, plural, one {Show # more change} other {Show # more changes}}', { count: hidden }) : t('Show older changes');
  return (
    <TouchableOpacity style={styles.more} onPress={onPress} disabled={busy} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ busy, disabled: busy }} testID={`changes-more-${group.id}`}>
      {busy ? <ActivityIndicator size="small" color={Theme.textMuted} /> : <Feather name={failed ? 'rotate-ccw' : 'chevron-down'} size={16} color={failed ? Theme.orange : Theme.textMuted} />}
      {hidden ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.headingCount}>{hidden}</RNText> : null}
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  content: { paddingBottom: 56 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10, backgroundColor: Theme.bg, padding: Spacing.xxl },
  centerText: { fontSize: 14, color: Theme.textMuted, textAlign: 'center' },
  none: { alignItems: 'center', gap: 10, padding: Spacing.xl },
  verb: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 8, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  verbText: { fontSize: 14, fontWeight: '500', color: Theme.accent },
  note: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingHorizontal: Spacing.lg, paddingTop: Spacing.md },
  noteText: { fontSize: 13, color: Theme.textMuted, flexShrink: 1 },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, paddingHorizontal: Spacing.lg, marginTop: Spacing.sm },
  dot: { width: 7, height: 7, borderRadius: 4 },
  headingText: { fontSize: 13.5, fontWeight: '600', color: Theme.text },
  headingCount: { fontSize: 12.5, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  grow: { flex: 1 },
  more: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44 },
}));
