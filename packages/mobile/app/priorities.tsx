// The phone's Priorities list, the twin of web's /priorities: every priority
// the viewer can read, in every workspace they hold, in sections per
// workspace and person (web's lib/prioritySections, laid out as rows by
// web lib/prioritySections sectionItems), under one row of chips, Group by and
// Compact (components/priorities/PrioritiesToolbar). Each priority has its
// title, its ⋯ and ten days of typing, then its open critical milestones,
// each carrying its state as a session mark (needs you and New session are
// the two that act, on a teammate's as on the viewer's own); polish and done
// milestones join them inline only while the Filter sheet's Show rows are on
// (web lib/priorityNav listedMilestones; priorities_view show_polish and
// show_done, off by default). A milestone opens in place to everything it is connected to.
// Each group ends in "Set aside and quiet n", folded, and under every section
// the Completed timeline holds the priorities whose critical path is done
// (web lib/priorityTimeline, components/priorities/CompletedTimeline): with
// no status filter, or Completed picked. A heading is its mark, name, count
// and a rule to the chevron; a tap anywhere on it folds it to that one line,
// and the toolbar's last icon folds or opens them all (web lib/priorityGlance;
// the folds are priorities_view.collapsed, so they follow to web). Above the list, Helping on lists the sessions the
// viewer started on teammates' priorities. The toolbar's search,
// Filter and Sort narrow and order it (web lib/priorityFilters, the pref
// usePriorityFilters reads): while anything narrows it, a line at the top
// says how many of how many show and why, the foot says what is hidden (and
// how many of those need the viewer) with one press to show it, and a list
// narrowed to nothing says so with the way back.
// Store-fed as web is: priorities.list feeds the `priorities` collection and
// the screen reads it; typing per day is an enrichment read beside it. Every
// model is web's (lib/priorityList buildModels), and every override is web's
// write (lib/priorityWrites).
import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { api as _api } from '@codecast/convex/convex/_generated/api';
import { effectivePriorityOrder, type PriorityHistory, type PriorityRow } from '@codecast/shared/contracts/priorities';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useActiveWorkspaceKey } from '@codecast/web/hooks/useWorkspaceCollection';
import { linkedPrRefs, linkedSessionIds, usePriorityLiveStates, usePriorityLookups, type LinkLookups } from '@codecast/web/hooks/usePriorityModels';
import { LIST_DAYS, buildModels, lastDays, localDayKey, type PriorityModel } from '@codecast/web/lib/priorityList';
import { nextPassLabel, pastBadge } from '@codecast/web/lib/priorities';
import { buildSections, itemRows, pageControls, sectionItems, visibleCount, type SectionItem } from '@codecast/web/lib/prioritySections';
import { effectiveHidden, facetCounts, hasFilters, hiddenByFilters, kindsOfModels, narrowedBy, pageRows, peopleOf, type MilestoneFacet } from '@codecast/web/lib/priorityFilters';
import { completedTimeline } from '@codecast/web/lib/priorityTimeline';
import type { MilestoneShow } from '@codecast/web/lib/priorityNav';
import { activeUnder, helpingOn, visibleItems } from '@codecast/web/lib/priorityGlance';
import { usePriorityFolds } from '@codecast/web/hooks/usePriorityFolds';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { PriorityFiltersProvider, usePriorityFiltersState, usePriorityList, usePrioritiesView } from '@/hooks/usePriorityList';
import { CLEAR_ALL_FILTERS, hiddenByFiltersText } from '@/lib/prioritiesList';
import { showCounts } from '@codecast/web/lib/priorityNav';
import { SessionStatusMark } from '@/components/marks';
import { ObjectMissing, objectStyles } from '@/components/objects/ObjectParts';
import { DayStrip, Milestones, More, PendingMark, priorityMenuSheet, type OwnOf } from '@/components/priorities/PriorityParts';
import { OwnerFace, PrioritiesToolbar } from '@/components/priorities/PrioritiesToolbar';
import { Legend } from '@/components/priorities/Legend';
import { PriorityHeading } from '@/components/priorities/PriorityHeading';
import { HelpingOn } from '@/components/priorities/HelpingOn';
import { CompletedTimeline } from '@/components/priorities/CompletedTimeline';
import { CollapseAllButton } from '@/components/priorities/FoldToggle';
import { showActionSheet } from '@/lib/popups';

const api = _api as any;

export default function PrioritiesScreen() {
  const Theme = useTheme();
  const { feed, rows, meta } = usePriorityList();
  // Typing per day, every workspace's in one answer, is computed on read from typed messages: an enrichment beside the rows, which paint without it.
  const history = useQueryNoThrow(
    api.priorities.history,
    { days: LIST_DAYS, tz_offset_minutes: new Date().getTimezoneOffset() },
    { remember: true },
  ).data as PriorityHistory | undefined;
  const now = useCoarseNow(30_000);
  // The list draws its own header, with its count.
  const header = <PrioritiesHeader count={null} />;
  if (rows.length === 0 && feed.error) {
    return (
      <>
        {header}
        <RNView style={styles.center} testID="priorities-error">
          <Feather name="alert-triangle" size={26} color={Theme.textMuted0} />
          <RNText style={styles.centerText}>Priorities didn't load</RNText>
          <TouchableOpacity onPress={feed.retry} style={styles.control} accessibilityRole="button">
            <RNText style={styles.controlText}>Try again</RNText>
          </TouchableOpacity>
        </RNView>
      </>
    );
  }
  if (rows.length === 0 && !feed.ready) return <>{header}<ObjectMissing what="Priorities" loading /></>;
  if (!rows.some((r) => r.status !== 'merged')) {
    // Web's empty state: when the pass next looks.
    const next = nextPassLabel(meta.next_pass_at, now);
    return (
      <>
        {header}
        <RNView style={styles.center} testID="priorities-empty">
          <Feather name="target" size={26} color={Theme.textMuted0} />
          <RNText style={styles.centerText}>No priorities yet</RNText>
          {next ? <RNText style={styles.dim}>{next}</RNText> : null}
        </RNView>
      </>
    );
  }
  return <PrioritiesView rows={rows} history={history} now={now} />;
}

const legend = () => <Legend />;

/** The screen's title, with the list's count beside it: everyone's active priorities shown, or "n of m" while anything narrows them. */
function PrioritiesHeader({ count }: { count: string | number | null }) {
  return <Stack.Screen options={{ title: count != null ? `Priorities · ${count}` : 'Priorities', headerRight: legend }} />;
}

function PrioritiesView({ rows, history, now }: { rows: PriorityRow[]; history: PriorityHistory | undefined; now: number }) {
  const [view, setView] = usePrioritiesView();
  const filtering = usePriorityFiltersState();
  const { filters, sort, hidden } = filtering;
  // Every priority on the page, hidden or filtered out or not: their models share one scale and give every facet's counts.
  const all = useMemo(() => pageRows(rows), [rows]);
  const pageWorkspaces = useMemo(() => [...new Set(all.map((r) => r.workspace))], [all]);
  const people = useMemo(() => peopleOf(all), [all]);
  const activeWorkspace = useActiveWorkspaceKey();
  const teams = useInboxStore((s) => s.teams);
  const workspaceNames = useMemo(() => Object.fromEntries((teams ?? []).map((t: any) => [`team:${t._id}`, String(t.name ?? 'Team')])), [teams]);
  const opts = useMemo(() => ({ activeWorkspace, hidden, workspaceNames }), [activeWorkspace, hidden, workspaceNames]);
  const days = useMemo(() => lastDays(LIST_DAYS, now), [now]);
  const todayIndex = days.indexOf(localDayKey(now));
  const ids = useMemo(() => linkedSessionIds(all), [all]);
  // Needs you exactly when the phone's own inbox files a session under Needs You.
  const live = usePriorityLiveStates(ids, now, 'phone');
  const models = useMemo(() => buildModels(all, history, live, days), [all, history, live, days]);
  const peak = useMemo(() => Math.max(1, ...models.flatMap((m) => m.counts)), [models]);
  const prs = useMemo(() => linkedPrRefs(all), [all]);
  const lookups = usePriorityLookups(ids, prs, pageWorkspaces);
  // Each row's open milestones by live state (the inbox's verdict laid over the server's): the milestone facet and Needs you first.
  const kindsOf = useMemo(() => kindsOfModels(models), [models]);
  // Sections read the kinds only when a milestone filter or Needs you first asks, so a live mark moving re-lays nothing else.
  const sectionKinds = filters.milestones.length || sort === 'needs_you' ? kindsOf : undefined;
  const counts = useMemo(() => facetCounts(rows, filters, hidden, kindsOf), [rows, filters, hidden, kindsOf]);
  // A one-workspace page never hides it (web lib/priorityFilters effectiveHidden), so it never reads as narrowed by it.
  const off = useMemo(() => effectiveHidden(rows, hidden), [rows, hidden]);
  const narrowed = hasFilters(filters) || pageWorkspaces.some((w) => off.includes(w));
  const controls = useMemo(() => pageControls(rows, { ...opts, workspaceCounts: narrowed ? counts.workspaces : undefined }), [rows, opts, narrowed, counts.workspaces]);
  const sections = useMemo(() => buildSections(rows, { ...opts, groupBy: view.groupBy, filters, sort, kindsOf: sectionKinds }), [rows, opts, view.groupBy, filters, sort, sectionKinds]);
  const items = useMemo(() => sectionItems(sections, { headings: controls.showSectionHeadings, people: controls.showGroupBy }), [sections, controls]);
  // The Completed timeline under the sections: every facet but status applies, and a status filter shows it only with Completed.
  const timeline = useMemo(() => completedTimeline(rows, filters, hidden, sectionKinds, now), [rows, filters, hidden, sectionKinds, now]);
  const folds = usePriorityFolds(view.collapsed, useCallback((collapsed: string[]) => setView({ collapsed }), [setView]), items);
  const shown = useMemo(() => visibleItems(items, folds.folded), [items, folds.folded]);
  const activeCounts = useMemo(() => activeUnder(items), [items]);
  // Helping on reads the hidden workspaces the sections apply, and no other filter.
  const helping = useMemo(() => helpingOn(rows, effectiveHidden(rows, hidden), live), [rows, hidden, live]);
  const hiddenNow = useMemo(() => (narrowed ? hiddenByFilters(rows, filters, hidden, kindsOf) : null), [narrowed, rows, filters, hidden, kindsOf]);
  const listed = useMemo(() => visibleCount(rows, hidden), [rows, hidden]);
  const clearAll = useCallback(() => filtering.set(CLEAR_ALL_FILTERS), [filtering]);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(new Set());
  const byId = useMemo(() => new Map(models.map((m) => [m.row.short_id, m])), [models]);
  const show = useMemo(() => ({ done: view.showDone, polish: view.showPolish }), [view.showDone, view.showPolish]);
  // What each Show row would add across the listed priorities, the set-aside folds included (as web counts it).
  const added = useMemo(() => showCounts(itemRows(items).flatMap((r) => { const m = byId.get(r.short_id); return m ? [m] : []; })), [items, byId]);
  // The owner's active priorities per workspace, in order: where a move, a merge or a session can go.
  const ownOf = useCallback<OwnOf>((row) => effectivePriorityOrder(rows.filter((r) => r.mine && r.workspace === row.workspace && r.status === 'active')), [rows]);
  const dim = filters.milestones.length ? filters.milestones : undefined;
  const block = (r: PriorityRow, face: boolean) => {
    const m = byId.get(r.short_id);
    return m ? <PriorityBlock key={r.short_id} model={m} days={days} todayIndex={todayIndex} peak={peak} now={now} lookups={lookups} own={ownOf} compact={view.compact} face={face} dim={dim} show={show} /> : null;
  };
  const toggleFold = (key: string) => setOpenFolds((s) => {
    const next = new Set(s);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  // Workspace grouping puts the owner's face after each rank, folded rows' too.
  const foldFace = sections.groupBy === 'workspace' || sections.groupBy === 'none';
  const item = (i: SectionItem, index: number) => {
    if (i.kind === 'row') return block(i.row, !!i.face);
    if (i.kind === 'heading') {
      return (
        <PriorityHeading
          key={`h:${i.key}`}
          item={i}
          first={index === 0}
          folded={folds.folded.has(i.key)}
          onToggle={folds.toggle}
          count={i.count ?? activeCounts.get(i.key)}
        />
      );
    }
    const open = openFolds.has(i.key);
    return (
      <Fragment key={`f:${i.key}`}>
        <PastFold item={i} open={open} onToggle={() => toggleFold(i.key)} />
        {open && i.rows.map((r) => block(r, foldFace))}
      </Fragment>
    );
  };
  const allHidden = controls.showChips && controls.workspaces.every((w) => hidden.includes(w.key));
  const hiddenLine = hiddenNow && hiddenNow.count > 0 ? <HiddenByFiltersLine count={hiddenNow.count} needsYou={hiddenNow.needsYou} more={false} /> : null;

  return (
    <PriorityFiltersProvider value={filtering}>
      <PrioritiesHeader count={narrowed ? `${counts.listed} of ${counts.total}` : listed} />
      <ScrollView style={objectStyles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" testID="priorities-screen">
        <PrioritiesToolbar
          controls={controls}
          view={view}
          groupBy={sections.groupBy}
          onChange={setView}
          filtering={filtering}
          off={off}
          counts={counts}
          showCounts={added}
          people={people}
          trailing={items.some((i) => i.kind === 'heading') ? <CollapseAllButton allFolded={folds.allFolded} onToggle={folds.toggleAll} /> : undefined}
        />
        {narrowed && (
          <FilterSummary
            listed={counts.listed}
            total={counts.total}
            what={narrowedBy(filters, people, controls.workspaces.filter((w) => off.includes(w.key)).map((w) => w.name))}
            onClear={clearAll}
          />
        )}
        {/* Above the sections, whatever the filters leave of them: it reads only the hidden workspaces. */}
        <HelpingOn items={helping} />
        {allHidden ? (
          <EmptyList icon="eye-off" title="Every workspace is hidden" action="Show all" onAction={() => filtering.set({ hidden: [] })} testID="priorities-all-hidden">{hiddenLine}</EmptyList>
        ) : !items.some((i) => i.kind !== 'heading') && timeline.count === 0 ? (
          <EmptyList icon="search" title="No priorities match" action="Clear filters" onAction={clearAll} testID="priorities-no-match">{hiddenLine}</EmptyList>
        ) : (
          <>
            {shown.map(item)}
            {hiddenNow && hiddenNow.count > 0 && (
              <RNView style={styles.foot} testID="priorities-hidden-foot">
                <HiddenByFiltersLine count={hiddenNow.count} needsYou={hiddenNow.needsYou} />
                <TouchableOpacity onPress={clearAll} style={styles.footPress} accessibilityRole="button" testID="priorities-show-hidden">
                  <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.footAction}>Show them</RNText>
                </TouchableOpacity>
              </RNView>
            )}
            <CompletedTimeline
              timeline={timeline}
              models={byId}
              now={now}
              lookups={lookups}
              own={ownOf}
              compact={view.compact}
              faces={controls.showGroupBy}
              workspaces={controls.showSectionHeadings}
              workspaceNames={workspaceNames}
            />
          </>
        )}
      </ScrollView>
    </PriorityFiltersProvider>
  );
}

/** The line at the top of a narrowed list: how many of how many show, what narrows them, and Clear. */
function FilterSummary({ listed, total, what, onClear }: { listed: number; total: number; what: string[]; onClear: () => void }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.summary} accessibilityRole="summary" testID="priorities-filter-summary">
      <Feather name="filter" size={13} color={Theme.text} />
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.summaryCount}>{listed} of {total}</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.summaryDot}>·</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={styles.summaryWhat}>{what.join(', ')}</RNText>
      <TouchableOpacity onPress={onClear} style={styles.summaryClear} accessibilityRole="button" testID="priorities-filter-summary-clear">
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.summaryClearText}>Clear</RNText>
      </TouchableOpacity>
    </RNView>
  );
}

/** "121 more hidden by filters · 3 need you": what the filters keep off the list, the ones that need the viewer first among it. */
function HiddenByFiltersLine({ count, needsYou, more = true }: { count: number; needsYou: number; more?: boolean }) {
  const words = hiddenByFiltersText(count, needsYou, more);
  return (
    <RNView style={styles.hiddenLine}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.hiddenText}>{words.hidden}</RNText>
      {words.needsYou && (
        <>
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.summaryDot}>·</RNText>
          <SessionStatusMark status="needs_you" size={12} />
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.needsYouText} testID="priorities-hidden-need-you">{words.needsYou}</RNText>
        </>
      )}
    </RNView>
  );
}

/** A list narrowed to nothing: what happened, and the one press back. */
function EmptyList({ icon, title, action, onAction, testID, children }: { icon: 'eye-off' | 'search'; title: string; action: string; onAction: () => void; testID: string; children?: ReactNode }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.empty} testID={testID}>
      <Feather name={icon} size={24} color={Theme.textMuted0} />
      <RNText style={styles.centerText}>{title}</RNText>
      {children}
      <TouchableOpacity onPress={onAction} style={styles.control} accessibilityRole="button" testID={`${testID}-action`}>
        <RNText style={styles.controlText}>{action}</RNText>
      </TouchableOpacity>
    </RNView>
  );
}

/** "Set aside and quiet n": a group's last row, starting at the titles' edge. */
function PastFold({ item, open, onToggle }: { item: Extract<SectionItem, { kind: 'past' }>; open: boolean; onToggle: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onToggle} style={styles.pastHead} accessibilityRole="button" accessibilityState={{ expanded: open }} testID={`priorities-past-${item.key}`}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.label}>SET ASIDE AND QUIET</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, { fontWeight: '400' }]}>{item.rows.length}</RNText>
      <Feather name={open ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

/** Memoized: typing in the search field re-renders the list with every block's props unchanged. */
const PriorityBlock = memo(function PriorityBlock({ model, days, todayIndex, peak, now, lookups, own, compact, face, dim, show }: {
  model: PriorityModel;
  days: string[];
  todayIndex: number;
  peak: number;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  /** One line: the head alone. */
  compact: boolean;
  /** The owner's face after the rank (Workspace grouping), over the milestones' marks. */
  face: boolean;
  /** A milestone-state filter is on: milestones in none of these states are dimmed, still listed. */
  dim?: readonly MilestoneFacet[];
  /** Which finished milestones show (the Filter sheet's Show rows). */
  show: MilestoneShow;
}) {
  const router = useRouter();
  const { row } = model;
  const past = row.status !== 'active';
  // The row's own correction, when no milestone line carries it.
  const pending = row.correction_pending && !model.milestones.some((m) => m.correctionPending);
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  const menu = () => {
    const { title, items } = priorityMenuSheet(row, own, openPriority);
    showActionSheet(title, items);
  };

  return (
    <RNView style={styles.block} testID={`priorities-row-${row.short_id}`}>
      <RNView style={styles.head}>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.rank}>{row.status === 'active' ? row.rank ?? '' : ''}</RNText>
        {face && <RNView style={styles.face}><OwnerFace row={row} /></RNView>}
        <RNView style={styles.headTitle}>
          <TouchableOpacity style={styles.titlePress} onPress={openPriority} accessibilityRole="link" testID={`priorities-open-${row.short_id}`}>
            <RNText style={[styles.title, past && styles.pastTitle]} numberOfLines={compact ? 1 : 2}>{row.title}</RNText>
          </TouchableOpacity>
          <More label={`More for ${row.title}`} onPress={menu} testID={`priorities-menu-${row.short_id}`} />
        </RNView>
        <DayStrip counts={model.counts} days={days} todayIndex={todayIndex} peak={peak} />
      </RNView>
      {!compact && (past || pending) && (
        <RNView style={styles.badges}>
          {past && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dim}>{pastBadge(row)}</RNText>}
          {pending && <PendingMark />}
        </RNView>
      )}
      {!compact && (
        <RNView style={styles.milestones}>
          <Milestones model={model} now={now} lookups={lookups} own={own} dim={dim} show={show} />
          {/* The list judged only part of this teammate's milestones (it reads only so many); the priority's screen has them all. */}
          {row.milestones_cut && (
            <TouchableOpacity style={styles.cut} onPress={openPriority} accessibilityRole="link" testID={`priorities-cut-${row.short_id}`}>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dim}>More milestones on its screen</RNText>
            </TouchableOpacity>
          )}
        </RNView>
      )}
    </RNView>
  );
});

const styles = themedStyles((Theme) => StyleSheet.create({
  cut: { minHeight: 44, justifyContent: 'center' },
  content: { paddingHorizontal: Spacing.lg, paddingTop: Spacing.sm, paddingBottom: 48 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10, backgroundColor: Theme.bg, padding: Spacing.xxl },
  centerText: { fontSize: 14, color: Theme.textMuted, textAlign: 'center' },
  control: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 8, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  controlText: { fontSize: 14, fontWeight: '500', color: Theme.accent },
  dim: { fontSize: 12, color: Theme.textDim },
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },

  block: { paddingTop: 6, paddingBottom: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  head: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44 },
  rank: { width: 18, textAlign: 'center', fontSize: 13.5, fontWeight: '600', color: Theme.textDim, fontVariant: ['tabular-nums'] },
  // Centred over the milestones' 44pt mark slots (milestones' 18 margin + 22 = the face's 26 + 14).
  face: { width: 28, alignItems: 'center' },
  // The ⋯ sits right after the title, however long it runs.
  headTitle: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' },
  titlePress: { flexShrink: 1, minHeight: 44, justifyContent: 'center', paddingVertical: 4 },
  title: { fontSize: 15, fontWeight: '700', color: Theme.text, lineHeight: 20 },
  pastTitle: { color: Theme.textMuted },
  badges: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 26, marginTop: -6 },
  // The marks' boxes line up under the title (each mark's 28pt box sits 8pt into its 44pt slot).
  milestones: { marginLeft: 18 },
  pastHead: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44, paddingLeft: 26 },

  summary: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, marginTop: 2, marginBottom: 6, paddingLeft: 10, borderRadius: 8, borderWidth: 1, borderColor: Theme.textDim, backgroundColor: Theme.bgAlt },
  summaryCount: { fontSize: 13, fontWeight: '700', color: Theme.text, fontVariant: ['tabular-nums'] },
  summaryDot: { fontSize: 13, color: Theme.textDim },
  summaryWhat: { flex: 1, minWidth: 0, fontSize: 13, color: Theme.textMuted },
  summaryClear: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 10 },
  summaryClearText: { fontSize: 13, fontWeight: '700', color: Theme.text, textDecorationLine: 'underline' },
  hiddenLine: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  hiddenText: { fontSize: 13, color: Theme.textMuted },
  needsYouText: { fontSize: 13, fontWeight: '700', color: Theme.text },
  foot: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 12, marginTop: 8, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.border },
  footPress: { minHeight: 44, justifyContent: 'center' },
  footAction: { fontSize: 13, fontWeight: '700', color: Theme.text, textDecorationLine: 'underline' },
  empty: { alignItems: 'center', gap: 10, paddingVertical: 48, paddingHorizontal: Spacing.lg },
}));
