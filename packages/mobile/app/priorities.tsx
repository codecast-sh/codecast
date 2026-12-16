// The phone's Priorities list, the twin of web's /priorities: every priority
// the viewer can read, in every workspace they hold, in sections per
// workspace and person (web's lib/prioritySections, laid out as rows by
// web lib/prioritySections sectionItems), under the one-row toolbar of
// Filter, Group and Sort faces, Search and View options
// (components/priorities/PrioritiesToolbar). Each priority has its
// whole title, wrapping when it does not fit (no day strip: a phone's width goes to the title), and
// its ⋯, then every open item (its sessions, plans and critical tasks, best
// first: components/priorities/Items), and one fold line, "4 done, 6 low priority". Each item line opens its
// native screen. On its owner's row of a priority its own session runs, the
// title opens that session's screen, which shows among the work only while it
// needs you (web lib/priorityList workModel); its goal sits between the title
// and the work (components/priorities/PriorityGoalLine).
// Each group ends in its "Sleeping n" fold (snoozed, each saying when it
// wakes; it wakes on time, hooks/usePriorityList) and its "Stashed n" fold
// (stashed, and quiet ones idle since a date). Under every section, the
// Evaluating section holds the priorities whose work is done and whose
// sessions are checking their goals, unranked (web lib/priorityFilters
// evaluatingRows, components/priorities/EvaluatingSection); under it
// the Completed timeline holds the priorities whose work stopped
// (web lib/priorityTimeline, components/priorities/CompletedTimeline): with
// no status filter, or Completed picked. A heading is its mark, name, count
// and a rule to the chevron; a tap anywhere on it folds it to that one line,
// and View options' Collapse all folds or opens them all (web lib/priorityGlance;
// the folds are priorities_view.collapsed, so they follow to web). Above the list, Helping on lists the sessions the
// viewer started on teammates' priorities. The toolbar's search,
// Filter and Sort narrow and order it (web lib/priorityFilters, the pref
// usePriorityFilters reads): while anything narrows it, the Filter face
// names what does, the title reads "n of m", the foot says what is hidden
// (and how many of those need the viewer) with one press to show it, and a
// list narrowed to nothing says so with the way back.
// Store-fed as web is: priorities.list feeds the `priorities` collection and
// the screen reads it; typing per day is an enrichment read beside it. Every
// model is web's (lib/priorityList buildModels), and every override is web's
// write (lib/priorityWrites).
import { Fragment, memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { PRIORITIES_PIN, togglePinnedTab } from '@/lib/tabPin';
import { goToTab } from '@/lib/tabNavigation';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { api as _api } from '@codecast/convex/convex/_generated/api';
import { effectivePriorityOrder, type PriorityHistory, type PriorityRow } from '@codecast/shared/contracts/priorities';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useActiveWorkspaceKey } from '@codecast/web/hooks/useWorkspaceCollection';
import { linkedSessionIds, usePriorityLiveStates } from '@codecast/web/hooks/usePriorityModels';
import { LIST_DAYS, buildModels, finishedSessions, lastDays, workModel, type PriorityModel } from '@codecast/web/lib/priorityList';
import { nextPassLabel } from '@codecast/web/lib/priorities';
import { buildSections, pageControls, sectionItems, showsFaces, visibleCount, type SectionItem } from '@codecast/web/lib/prioritySections';
import { effectiveHidden, evaluatingRows, facetCounts, hasFilters, hiddenByFilters, kindsOfModels, ownByDefault, pageRows, peopleOf } from '@codecast/web/lib/priorityFilters';
import { completedTimeline } from '@codecast/web/lib/priorityTimeline';
import { activeUnder, helpingOn, visibleItems } from '@codecast/web/lib/priorityGlance';
import { usePriorityFolds } from '@codecast/web/hooks/usePriorityFolds';
import { usePriorityHandicap, usePriorityHandicaps } from '@codecast/web/hooks/usePriorityHandicaps';
import { handicapText } from '@codecast/web/store/priorityOrder';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { PriorityFiltersProvider, usePriorityFiltersState, usePriorityList, usePrioritiesView } from '@/hooks/usePriorityList';
import { CLEAR_ALL_FILTERS, hiddenByFiltersText, priorityTitleRoute, rowBadge } from '@/lib/prioritiesList';
import { SessionStatusMark } from '@/components/marks';
import { ObjectMissing, objectStyles } from '@/components/objects/ObjectParts';
import { More, PendingMark, priorityMenuSheet, type OwnOf } from '@/components/priorities/PriorityParts';
import { ItemList } from '@/components/priorities/Items';
import { PriorityGoalLine } from '@/components/priorities/PriorityGoalLine';
import { OwnerFace, PrioritiesToolbar } from '@/components/priorities/PrioritiesToolbar';
import { Legend } from '@/components/priorities/Legend';
import { ScreenHeader } from '@/components/nav/ScreenHeader';
import { PriorityHeading } from '@/components/priorities/PriorityHeading';
import { PriorityFold } from '@/components/priorities/PriorityFold';
import { HelpingOn } from '@/components/priorities/HelpingOn';
import { CompletedTimeline } from '@/components/priorities/CompletedTimeline';
import { EvaluatingSection } from '@/components/priorities/EvaluatingSection';
import { WorkspaceMark } from '@/components/priorities/PrioritiesToolbar';
import { showActionSheet } from '@/lib/popups';
import { mixColor } from '@/lib/solColor';

const api = _api as any;

export default function PrioritiesScreen() {
  return <PrioritiesList leading="back" />;
}

/** The list, pushed over the tabs (‹ in its header) or as the bottom bar's pinned tab (☰; app/(tabs)/pinned.tsx). */
export function PrioritiesList({ leading }: { leading: Leading }) {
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
  const header = <PrioritiesHeader leading={leading} count={null} />;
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
  return <PrioritiesView leading={leading} rows={rows} history={history} now={now} />;
}

type Leading = 'menu' | 'back';

/** View options' Pin to bottom bar: the list takes the bar's one slot (lib/tabPin), replacing a pinned conversation. Unpinned from its own tab (☰, app/(tabs)/pinned.tsx), which then leaves the bar, it goes back to the inbox. */
function useBottomBarPin(leading: Leading): { on: boolean; onToggle: () => void } {
  const router = useRouter();
  const current = useInboxStore((s) => s.clientState?.ui?.mobile_tab_session ?? null);
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  return {
    on: current === PRIORITIES_PIN,
    onToggle: () => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      updateClientUI({ mobile_tab_session: togglePinnedTab(current, PRIORITIES_PIN) });
      if (leading === 'menu') goToTab(router, '/(tabs)/inbox');
    },
  };
}

/** The screen's header, drawn as Tasks and Docs draw theirs (components/nav/ScreenHeader): the title with the list's count in its pill (everyone's active priorities shown, or "n of m" while the filters hide some), the legend's ⓘ, and the toolbar beneath. */
function PrioritiesHeader({ leading, count, children }: { leading: Leading; count: string | number | null; children?: ReactNode }) {
  return (
    <ScreenHeader leading={leading} title="Priorities" count={count} right={<Legend />} testID="priorities-header">
      {children ? <RNView style={styles.toolbar}>{children}</RNView> : null}
    </ScreenHeader>
  );
}

function PrioritiesView({ leading, rows, history, now }: { leading: Leading; rows: PriorityRow[]; history: PriorityHistory | undefined; now: number }) {
  const [view, setView] = usePrioritiesView();
  // Every priority on the page, hidden or filtered out or not: their models share one scale and give every facet's counts.
  const all = useMemo(() => pageRows(rows), [rows]);
  const viewer = useInboxStore((s) => s.currentUser?._id) as string | undefined;
  const filtering = usePriorityFiltersState(ownByDefault(all, viewer));
  const { filters, sort, hidden } = filtering;
  const pageWorkspaces = useMemo(() => [...new Set(all.map((r) => r.workspace))], [all]);
  const people = useMemo(() => peopleOf(all), [all]);
  const activeWorkspace = useActiveWorkspaceKey();
  const teams = useInboxStore((s) => s.teams);
  const workspaceNames = useMemo(() => Object.fromEntries((teams ?? []).map((t: any) => [`team:${t._id}`, String(t.name ?? 'Team')])), [teams]);
  // The handicaps a mod publishes: the Rank sort orders by rank + handicap across workspaces (web lib/prioritySections).
  const handicaps = usePriorityHandicaps();
  const opts = useMemo(() => ({ activeWorkspace, hidden, workspaceNames, handicaps }), [activeWorkspace, hidden, workspaceNames, handicaps]);
  const days = useMemo(() => lastDays(LIST_DAYS, now), [now]);
  const ids = useMemo(() => linkedSessionIds(all), [all]);
  // Needs you exactly when the phone's own inbox files a session under Needs You.
  const live = usePriorityLiveStates(ids, now, 'phone');
  const models = useMemo(() => buildModels(all, history, live, days), [all, history, live, days]);
  // Each row's open items by live state (the inbox's verdict laid over the server's): the item facet and Needs you first.
  const kindsOf = useMemo(() => kindsOfModels(models), [models]);
  // Sections read the kinds only when an item filter or Needs you first asks, so a live mark moving re-lays nothing else.
  const sectionKinds = filters.items.length || sort === 'needs_you' ? kindsOf : undefined;
  const counts = useMemo(() => facetCounts(rows, filters, hidden, kindsOf), [rows, filters, hidden, kindsOf]);
  // A one-workspace page never hides it (web lib/priorityFilters effectiveHidden), so it never reads as narrowed by it.
  const off = useMemo(() => effectiveHidden(rows, hidden), [rows, hidden]);
  const narrowed = hasFilters(filters) || pageWorkspaces.some((w) => off.includes(w));
  const controls = useMemo(() => pageControls(rows, { ...opts, workspaceCounts: narrowed ? counts.workspaces : undefined }), [rows, opts, narrowed, counts.workspaces]);
  const sections = useMemo(() => buildSections(rows, { ...opts, groupBy: view.groupBy, filters, sort, kindsOf: sectionKinds }), [rows, opts, view.groupBy, filters, sort, sectionKinds]);
  const faces = showsFaces(controls, filters);
  const items = useMemo(() => sectionItems(sections, { headings: controls.showSectionHeadings, people: faces }), [sections, controls.showSectionHeadings, faces]);
  // The Completed timeline under the sections: every facet but status applies, and a status filter shows it only with Completed.
  const timeline = useMemo(() => completedTimeline(rows, filters, hidden, sectionKinds, now), [rows, filters, hidden, sectionKinds, now]);
  // The Evaluating section, between the sections and the timeline: every facet but status applies, as to the timeline.
  const evaluating = useMemo(() => evaluatingRows(rows, filters, hidden, sectionKinds), [rows, filters, hidden, sectionKinds]);
  const folds = usePriorityFolds(view.collapsed, useCallback((collapsed: string[]) => setView({ collapsed }), [setView]), items);
  const shown = useMemo(() => visibleItems(items, folds.folded), [items, folds.folded]);
  const activeCounts = useMemo(() => activeUnder(items), [items]);
  // Helping on reads the hidden workspaces the sections apply, and no other filter.
  const helping = useMemo(() => helpingOn(rows, effectiveHidden(rows, hidden), live), [rows, hidden, live]);
  const hiddenNow = useMemo(() => (narrowed ? hiddenByFilters(rows, filters, hidden, kindsOf) : null), [narrowed, rows, filters, hidden, kindsOf]);
  const listed = useMemo(() => visibleCount(rows, hidden), [rows, hidden]);
  const clearAll = useCallback(() => filtering.set(CLEAR_ALL_FILTERS), [filtering]);
  const pin = useBottomBarPin(leading);
  const [openFolds, setOpenFolds] = useState<ReadonlySet<string>>(new Set());
  const byId = useMemo(() => new Map(models.map((m) => [m.row.short_id, m])), [models]);
  // The owner's active priorities per workspace, in order: where a move, a merge or a session can go.
  const ownOf = useCallback<OwnOf>((row) => effectivePriorityOrder(rows.filter((r) => r.mine && r.workspace === row.workspace && r.status === 'active')), [rows]);
  const block = (r: PriorityRow, face: boolean, mark = false) => {
    const m = byId.get(r.short_id);
    return m ? <PriorityBlock key={r.short_id} model={m} now={now} own={ownOf} compact={view.compact} face={face} mark={mark} /> : null;
  };
  const toggleFold = (key: string) => setOpenFolds((s) => {
    const next = new Set(s);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  // Workspace grouping puts the owner's face after each rank, folded rows' too, when the page shows more than one person.
  const foldFace = faces && (sections.groupBy === 'workspace' || sections.groupBy === 'none');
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
        <PriorityFold item={i} open={open} onToggle={() => toggleFold(i.key)} />
        {open && i.rows.map((r) => block(r, foldFace))}
      </Fragment>
    );
  };
  const allHidden = controls.showChips && controls.workspaces.every((w) => hidden.includes(w.key));
  const hiddenLine = hiddenNow && hiddenNow.count > 0 ? <HiddenByFiltersLine count={hiddenNow.count} needsYou={hiddenNow.needsYou} more={false} /> : null;

  return (
    <PriorityFiltersProvider value={filtering}>
      {/* "n of m" only while the filters hide some: the default You filter over a list of only yours reads as the plain count. */}
      <PrioritiesHeader leading={leading} count={!narrowed ? listed : counts.listed < counts.total ? `${counts.listed} of ${counts.total}` : counts.listed}>
        <PrioritiesToolbar
          controls={controls}
          view={view}
          groupBy={sections.groupBy}
          onChange={setView}
          filtering={filtering}
          off={off}
          counts={counts}
          people={people}
          folds={items.some((i) => i.kind === 'heading') ? { allFolded: folds.allFolded, onToggle: folds.toggleAll } : undefined}
          pin={pin}
        />
      </PrioritiesHeader>
      <ScrollView style={objectStyles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" testID="priorities-screen">
        {/* Above the sections, whatever the filters leave of them: it reads only the hidden workspaces. */}
        <HelpingOn items={helping} />
        {allHidden ? (
          <EmptyList icon="eye-off" title="Every workspace is hidden" action="Show all" onAction={() => filtering.set({ hidden: [] })} testID="priorities-all-hidden">{hiddenLine}</EmptyList>
        ) : !items.some((i) => i.kind !== 'heading') && !evaluating.length && !view.showCompleted && timeline.count > 0 ? (
          // Only completed priorities match, and View options hides them: the way back is that option, not the filters.
          <EmptyList icon="eye-off" title="History is hidden" action="Show history" onAction={() => setView({ show_completed: true })} testID="priorities-completed-hidden" />
        ) : !items.some((i) => i.kind !== 'heading') && !evaluating.length && timeline.count === 0 ? (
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
            {/* Under no workspace heading, so each row names its workspace when several show. */}
            <EvaluatingSection rows={evaluating} block={(r) => block(r, faces, controls.showSectionHeadings)} />
            {view.showCompleted && (
              <CompletedTimeline
                timeline={timeline}
                models={byId}
                now={now}
                own={ownOf}
                compact={view.compact}
                expanded={view}
                faces={faces}
                workspaces={controls.showSectionHeadings}
                workspaceNames={workspaceNames}
              />
            )}
          </>
        )}
      </ScrollView>
    </PriorityFiltersProvider>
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

/** Memoized: typing in the search field re-renders the list with every block's props unchanged. */
const PriorityBlock = memo(function PriorityBlock({ model, now, own, compact, face, mark }: {
  model: PriorityModel;
  now: number;
  own: OwnOf;
  /** One line: the head alone. */
  compact: boolean;
  /** The owner's face after the rank (Workspace grouping). */
  face: boolean;
  /** Its workspace's mark before its ⋯: a row under no workspace heading while several show (the Evaluating section). */
  mark?: boolean;
}) {
  const router = useRouter();
  const { row } = model;
  // Where it stands, under its title: when it wakes, or Idle since, Stashed, Done; nothing while it is open.
  const badge = rowBadge(row, now);
  const past = badge != null;
  const pending = row.correction_pending;
  // The ranks its workspace moves down this hour, which a mod publishes: "+3" beside the rank, as web's list shows it.
  const handicap = usePriorityHandicap(row.workspace);
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  // On its owner's row of a priority its session runs, the title opens that session; its ⋯'s Open page, the priority's screen.
  const titleRoute = priorityTitleRoute(model);
  const menu = () => {
    const { title, items } = priorityMenuSheet(row, own, openPriority, finishedSessions(model));
    showActionSheet(title, items);
  };

  return (
    <RNView style={styles.block} testID={`priorities-row-${row.short_id}`}>
      <RNView style={styles.head}>
        <RNView style={styles.rankColumn}>
          {row.status === 'active' && row.rank != null && (
            <RNView style={styles.rankDisc} testID={`priorities-rank-${row.short_id}`}>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.rankDigits}>{row.rank}</RNText>
            </RNView>
          )}
          {/* An evaluating one left the ranking: the rank's disc as an empty ring (web PriorityBlock Rank). */}
          {row.status === 'evaluating' && <RNView style={styles.evaluatingRing} testID={`priorities-evaluating-ring-${row.short_id}`} />}
        </RNView>
        {face && <RNView style={styles.face}><OwnerFace row={row} /></RNView>}
        <RNView style={styles.headTitle}>
          {row.status === 'active' && row.rank != null && !!handicap && (
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.handicap} testID={`priorities-handicap-${row.short_id}`}>{handicapText(handicap)}</RNText>
          )}
          <TouchableOpacity style={styles.titlePress} onPress={() => router.push(titleRoute as never)} accessibilityRole="link" testID={`priorities-open-${row.short_id}`}>
            <RNText style={[styles.title, past && styles.pastTitle]} numberOfLines={compact ? 1 : undefined}>{row.title}</RNText>
          </TouchableOpacity>
          {mark && <RNView style={styles.mark} testID={`priorities-workspace-${row.short_id}`}><WorkspaceMark workspace={row.workspace} size={12} /></RNView>}
          <More label={`More for ${row.title}`} onPress={menu} testID={`priorities-menu-${row.short_id}`} />
        </RNView>
      </RNView>
      {!compact && (past || pending) && (
        <RNView style={styles.badges}>
          {past && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dim} testID={`priorities-badge-${row.short_id}`}>{badge}</RNText>}
          {pending && <PendingMark />}
        </RNView>
      )}
      {!compact && (
        <RNView style={styles.items}>
          <PriorityGoalLine row={row} />
          <ItemList model={workModel(model)} now={now} own={own} />
        </RNView>
      )}
    </RNView>
  );
});

const styles = themedStyles((Theme) => StyleSheet.create({
  content: { paddingHorizontal: Spacing.lg, paddingTop: Spacing.sm, paddingBottom: 48 },
  // The toolbar under the header's title row, on its surface, its faces on the content's edge.
  toolbar: { paddingHorizontal: Spacing.lg, paddingBottom: 2, marginTop: -6 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10, backgroundColor: Theme.bg, padding: Spacing.xxl },
  centerText: { fontSize: 14, color: Theme.textMuted, textAlign: 'center' },
  control: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 8, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  controlText: { fontSize: 14, fontWeight: '500', color: Theme.accent },
  dim: { fontSize: 12, color: Theme.textDim },
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },

  block: { paddingTop: 6, paddingBottom: 6, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  // The title is whole, wrapping when it does not fit (Compact keeps it to one line); the rank, face and ⋯ sit on its first line.
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, minHeight: 44 },
  // The rank in a filled cyan disc centred on the title's first line, as web's (PriorityBlock RANK_BADGE, its fill lib/priorities RANK_FILL).
  // The column stays 18 so titles align; the negative margin lets a two-digit disc grow into the gap on either side instead of clipping.
  rankColumn: { width: 18, alignItems: 'center' },
  rankDisc: { marginTop: 13, marginHorizontal: -4, minWidth: 18, height: 18, paddingHorizontal: 3, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: mixColor(Theme.cyan, 70, Theme.text) },
  evaluatingRing: { marginTop: 14, width: 16, height: 16, borderRadius: 8, borderWidth: 1.5, borderColor: mixColor(Theme.cyan, 70, Theme.text), opacity: 0.8 },
  rankDigits: { fontSize: 11, lineHeight: 13, fontWeight: '600', color: Theme.bg, fontVariant: ['tabular-nums'] },
  // On the title's first line (its 12 of padding and 20 of line), before it.
  handicap: { marginTop: 15, marginRight: 4, fontSize: 11, lineHeight: 14, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  face: { width: 28, height: 44, alignItems: 'center', justifyContent: 'center' },
  // The ⋯ sits right after the title, however long it runs.
  headTitle: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'flex-start' },
  titlePress: { flexShrink: 1, minHeight: 44, justifyContent: 'center', paddingVertical: 12 },
  title: { fontSize: 15, fontWeight: '700', color: Theme.text, lineHeight: 20 },
  mark: { height: 44, marginLeft: 6, justifyContent: 'center' },
  pastTitle: { color: Theme.textMuted },
  badges: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingLeft: 26, marginTop: -6 },
  // The items start at the titles' edge (the rank column, 18, and its gap, 8).
  items: { marginLeft: 26 },

  summaryDot: { fontSize: 13, color: Theme.textDim },
  hiddenLine: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  hiddenText: { fontSize: 13, color: Theme.textMuted },
  needsYouText: { fontSize: 13, fontWeight: '700', color: Theme.text },
  foot: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 12, marginTop: 8, paddingTop: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: Theme.border },
  footPress: { minHeight: 44, justifyContent: 'center' },
  footAction: { fontSize: 13, fontWeight: '700', color: Theme.text, textDecorationLine: 'underline' },
  empty: { alignItems: 'center', gap: 10, paddingVertical: 48, paddingHorizontal: Spacing.lg },
}));
