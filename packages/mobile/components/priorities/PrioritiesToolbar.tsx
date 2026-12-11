// The phone Priorities list's view controls (web's PrioritiesToolbar). Row
// one: the search field, Filter (a sheet: Show, the Done and Polish
// milestones the list leaves out unless turned on, then every facet with its
// faceted count, web lib/priorityFilters), Sort and Group by (picker sheets), Compact,
// each a 44pt icon; Sort and Group by off their default are filled and
// dotted. Row two, when the page holds more than one workspace or anything
// narrows it: a chip per workspace (they are the workspace facet: filled
// when shown; dashed, unfilled, struck through, eye-off and an × when off),
// then a pill per filter that is on (square, filled in the text colour, with
// its ×), in one sideways scroller under edge fades, Clear all pinned after
// it. Which controls show is web's lib/prioritySections pageControls; the
// filters ride clientState.ui.priorities_view through usePriorityFilters
// (hooks/usePriorityList), and Show rides it as show_done and show_polish
// beside Group by and Compact, so they follow the person to every device.
// Clear all (the chip row's and the sheet's, web's Filter ×) clears the
// filters and turns Show off. Also
// the marks the list's headings and rows share: a workspace's icon and a
// person's face.
import { memo, useRef, useState, type ReactNode } from 'react';
import { Image, ScrollView, StyleSheet, TouchableOpacity, View as RNView, useWindowDimensions } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { Text as RNText, TextInput } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { DEFAULT_GROUP_BY, GROUP_BY_LABEL, type GroupBy, type PageControls } from '@codecast/web/lib/prioritySections';
import { DEFAULT_SORT, SORT_LABEL, filterPills, hasFilters, type FacetCounts, type FilterPerson, type FilterPill, type MilestoneFacet } from '@codecast/web/lib/priorityFilters';
import { sameEdges, scrollEdges, type ScrollEdges } from '@codecast/web/lib/scrollEdges';
import { workspaceMarkOf } from '@codecast/web/store/priorityOrder';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { PrioritiesViewPatch, PrioritiesViewPrefs, PriorityFiltersState } from '@/hooks/usePriorityList';
import { TEAM_ICON_EMOJI } from '@/lib/teamIconEmoji';
import { CLEAR_ALL_FILTERS, filterSheetSections, filtersOn, groupBySheet, sortSheet, toggleHidden, type FilterSheetRow } from '@/lib/prioritiesList';
import type { ShowCounts } from '@codecast/web/lib/priorityNav';
import { showActionSheet } from '@/lib/popups';
import { BottomSheet } from '@/components/BottomSheet';
import { SessionStatusMark } from '@/components/marks';

/** A workspace's mark: the person icon for the viewer's own, else its team's emoji, else the team glyph. */
export function WorkspaceMark({ workspace, size = 13, dim }: { workspace: string; size?: number; dim?: boolean }) {
  const Theme = useTheme();
  const teams = useInboxStore((s) => s.teams);
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const mark = workspaceMarkOf(workspace, teams, viewerId);
  const opacity = dim ? 0.5 : 1;
  if (!mark || mark.personal) return <Feather name="user" size={size} color={Theme.textMuted} style={{ opacity }} />;
  const emoji = mark.icon ? TEAM_ICON_EMOJI[mark.icon] : undefined;
  if (emoji) return <RNText style={{ fontSize: size - 1, opacity }}>{emoji}</RNText>;
  return <Feather name="users" size={size} color={Theme.textMuted} style={{ opacity }} />;
}

/** A priority's owner's face (their image, else their initial); the viewer's reads "You". */
export function OwnerFace({ row, size = 18 }: { row: Pick<PriorityRow, 'owner' | 'owner_image' | 'mine'>; size?: number }) {
  const [failed, setFailed] = useState(false);
  const box = { width: size, height: size, borderRadius: size / 2 };
  const label = row.mine ? 'You' : row.owner;
  if (row.owner_image && !failed) {
    return <Image source={{ uri: row.owner_image }} style={box} accessibilityLabel={label} onError={() => setFailed(true)} />;
  }
  return (
    <RNView style={[styles.initial, box]} accessible accessibilityLabel={label}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.initialText, { fontSize: Math.round(size * 0.55) }]}>{row.owner.trim()[0]?.toUpperCase() || '?'}</RNText>
    </RNView>
  );
}

const FADE = 24;

export function PrioritiesToolbar({ controls, view, groupBy, onChange, filtering, off, counts, showCounts, people, trailing }: {
  controls: PageControls;
  view: PrioritiesViewPrefs;
  /** The grouping the list draws (lib/prioritySections effectiveGroupBy). */
  groupBy: GroupBy;
  onChange: (patch: PrioritiesViewPatch) => void;
  /** The filters (hooks/usePriorityList usePriorityFiltersState): the chips are the workspace facet. */
  filtering: PriorityFiltersState;
  /** The workspaces the list hides (web lib/priorityFilters effectiveHidden): none on a one-workspace page. */
  off: readonly string[];
  /** Each option's faceted count (web lib/priorityFilters facetCounts). */
  counts: FacetCounts;
  /** What the Filter sheet's Show rows would add to the list (web lib/priorityNav showCounts). */
  showCounts: ShowCounts;
  /** Everyone with a priority on the page, the viewer first. */
  people: FilterPerson[];
  /** Drawn last, after Compact. */
  trailing?: ReactNode;
}) {
  const Theme = useTheme();
  const { filters, hidden, sort, set } = filtering;
  const [filterOpen, setFilterOpen] = useState(false);
  const narrowed = hasFilters({ ...filters, q: filtering.text }) || controls.workspaces.some((w) => off.includes(w.key));
  const pills = filterPills(filters, people);
  const showing = view.showDone || view.showPolish;
  // The badge counts the Show rows that are on too: web's Filter face names them.
  const on = filtersOn(filters) + Number(view.showDone) + Number(view.showPolish);
  const clear = () => {
    set(CLEAR_ALL_FILTERS);
    if (showing) onChange({ show_done: false, show_polish: false });
  };
  const pickGroupBy = () => showActionSheet('Group by', groupBySheet(controls.groupByOptions, groupBy, (g) => onChange({ group_by: g })));
  const pickSort = () => showActionSheet('Sort', sortSheet(sort, (s) => set({ sort: s })));
  const sortOff = sort !== DEFAULT_SORT;
  const groupOff = groupBy !== DEFAULT_GROUP_BY;
  return (
    <RNView testID="priorities-toolbar">
      <RNView style={styles.bar}>
        <SearchField text={filtering.text} set={set} />
        <TouchableOpacity
          onPress={() => setFilterOpen(true)}
          style={[styles.icon, on > 0 && { backgroundColor: Theme.bgAlt }]}
          accessibilityRole="button"
          accessibilityLabel={on ? `Filter, ${on} on` : 'Filter'}
          testID="priorities-filter"
        >
          <Feather name="filter" size={16} color={on ? Theme.text : Theme.textMuted} />
          {on > 0 && <RNView style={styles.badge}><RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.badgeText}>{on}</RNText></RNView>}
        </TouchableOpacity>
        <TouchableOpacity
          onPress={pickSort}
          style={[styles.icon, sortOff && { backgroundColor: Theme.bgAlt }]}
          accessibilityRole="button"
          accessibilityLabel={`Sorted by ${SORT_LABEL[sort].toLowerCase()}`}
          testID="priorities-sort"
        >
          <MaterialCommunityIcons name="sort" size={17} color={sortOff ? Theme.text : Theme.textMuted} />
          {sortOff && <RNView style={styles.dot} testID="priorities-sort-off-default" />}
        </TouchableOpacity>
        {controls.showGroupBy && (
          <TouchableOpacity
            onPress={pickGroupBy}
            style={[styles.icon, groupOff && { backgroundColor: Theme.bgAlt }]}
            accessibilityRole="button"
            accessibilityLabel={`Grouped by ${GROUP_BY_LABEL[groupBy].toLowerCase()}`}
            testID="priorities-group-by"
          >
            <Feather name="layers" size={16} color={groupOff ? Theme.text : Theme.textMuted} />
            {groupOff && <RNView style={styles.dot} />}
          </TouchableOpacity>
        )}
        <TouchableOpacity
          onPress={() => onChange({ compact: !view.compact })}
          style={[styles.icon, view.compact && { backgroundColor: Theme.bgAlt }]}
          accessibilityRole="button"
          accessibilityLabel="Compact"
          accessibilityState={{ selected: view.compact }}
          testID="priorities-compact"
        >
          <Feather name="align-justify" size={16} color={view.compact ? Theme.text : Theme.textMuted} />
        </TouchableOpacity>
        {trailing}
      </RNView>
      {(controls.showChips || pills.length > 0 || narrowed) && (
        <ChipRow clear={narrowed || showing ? <ClearAll onPress={clear} testID="priorities-clear-all" /> : null}>
          {controls.showChips && controls.workspaces.map((w) => (
            <WorkspaceChip key={w.key} workspace={w.key} name={w.name} on={!hidden.includes(w.key)} onToggle={() => set({ hidden: toggleHidden(hidden, w.key) })} />
          ))}
          {pills.map((p) => <PillButton key={p.key} pill={p} onRemove={() => set(p.remove)} />)}
        </ChipRow>
      )}
      <FilterSheet
        visible={filterOpen}
        onClose={() => setFilterOpen(false)}
        filtering={filtering}
        view={view}
        onChange={onChange}
        counts={counts}
        showCounts={showCounts}
        people={people}
        workspaces={controls.workspaces}
        showWorkspaces={controls.showChips}
        clearable={narrowed || showing}
        onClear={clear}
      />
    </RNView>
  );
}

/**
 * The search field: its text is the screen's own (no store write per key),
 * and the list filters on it a beat behind. Memoized, so only a change of
 * its text renders it.
 */
const SearchField = memo(function SearchField({ text, set }: { text: string; set: PriorityFiltersState['set'] }) {
  const Theme = useTheme();
  return (
    <RNView style={styles.search}>
      <Feather name="search" size={14} color={Theme.textDim} style={styles.searchIcon} />
      <TextInput
        value={text}
        onChangeText={(q) => set({ q })}
        placeholder="Search"
        placeholderTextColor={Theme.textDim}
        accessibilityLabel="Filter priorities"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        returnKeyType="search"
        style={styles.searchInput}
        testID="priorities-search"
      />
      {text ? (
        <TouchableOpacity onPress={() => set({ q: '' })} style={styles.searchClear} accessibilityRole="button" accessibilityLabel="Clear search" testID="priorities-search-clear">
          <Feather name="x" size={14} color={Theme.textDim} />
        </TouchableOpacity>
      ) : null}
    </RNView>
  );
});

function ClearAll({ onPress, testID }: { onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.clearAll} accessibilityRole="button" testID={testID}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.clearAllText}>Clear all</RNText>
    </TouchableOpacity>
  );
}

/** A workspace chip. Turned off it narrows the page, so it reads as off without colour: a dashed edge, no fill, an eye struck out, its name struck through and an × (the press shows it again). */
function WorkspaceChip({ workspace, name, on, onToggle }: { workspace: string; name: string; on: boolean; onToggle: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity
      onPress={onToggle}
      style={styles.chipPress}
      accessibilityRole="button"
      accessibilityLabel={on ? name : `${name}, hidden`}
      accessibilityState={{ selected: on }}
      accessibilityHint={on ? `Hides ${name}` : `Shows ${name}`}
      testID={`priorities-chip-${workspace}`}
    >
      <RNView style={[styles.chip, on ? styles.chipOn : styles.chipOff]}>
        {on ? <WorkspaceMark workspace={workspace} size={12} /> : <Feather name="eye-off" size={12} color={Theme.textMuted} />}
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={[styles.chipText, !on && styles.chipTextOff]}>{name}</RNText>
        {!on && <Feather name="x" size={13} color={Theme.text} testID={`priorities-chip-x-${workspace}`} />}
      </RNView>
    </TouchableOpacity>
  );
}

/** A filter that is on: square-cornered and filled in the text colour, unlike any round chip, with its × always drawn. The whole pill takes it off. */
function PillButton({ pill, onRemove }: { pill: FilterPill; onRemove: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onRemove} style={styles.chipPress} accessibilityRole="button" accessibilityLabel={`Remove ${pill.label}`} testID={`priorities-pill-${pill.key}`}>
      <RNView style={styles.pill}>
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={styles.pillText}>{pill.label}</RNText>
        <Feather name="x" size={13} color={Theme.bg} />
      </RNView>
    </TouchableOpacity>
  );
}

/** Row two: chips then pills in one sideways scroller under an edge fade, Clear all pinned after it. */
function ChipRow({ children, clear }: { children: ReactNode; clear: ReactNode }) {
  const [edges, setEdges] = useState<ScrollEdges>({ left: false, right: false });
  const scroll = useRef(0);
  const viewport = useRef(0);
  const content = useRef(0);
  const measure = () => {
    const next = scrollEdges(scroll.current, viewport.current, content.current);
    setEdges((e) => (sameEdges(e, next) ? e : next));
  };
  return (
    <RNView style={styles.row2}>
      <RNView style={styles.chipsBox}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}
          testID="priorities-chips"
          scrollEventThrottle={32}
          onScroll={(e) => { scroll.current = e.nativeEvent.contentOffset.x; measure(); }}
          onLayout={(e) => { viewport.current = e.nativeEvent.layout.width; measure(); }}
          onContentSizeChange={(w) => { content.current = w; measure(); }}
        >
          {children}
        </ScrollView>
        {/* A fade on each edge with more past it: the right while more lie that way, the left once scrolled. */}
        {edges.left && <EdgeFade side="left" />}
        {edges.right && <EdgeFade side="right" />}
      </RNView>
      {clear}
    </RNView>
  );
}

const MILESTONE_MARK: Record<MilestoneFacet, ReactNode> = {
  needs_you: <SessionStatusMark status="needs_you" size={13} />,
  error: <SessionStatusMark status="error" size={13} />,
  working: <SessionStatusMark status="working" size={13} />,
  shipping: <SessionStatusMark status="shipping" size={13} />,
  finished: <SessionStatusMark status="done" size={13} />,
  dormant: <SessionStatusMark status="dormant" size={13} />,
  idle: <SessionStatusMark status="idle" size={13} />,
  start: null,
};

/**
 * Filter (web's FilterMenu) as a sheet: Show (Done and Polish milestones,
 * each with what it would add), then Person, Workspace, Status, Milestones
 * and More, checkbox rows with each option's count on the right
 * (lib/prioritiesList filterSheetSections). It stays up while several are
 * picked; Clear all and Done at its head.
 */
function FilterSheet({ visible, onClose, filtering, view, onChange, counts, showCounts, people, workspaces, showWorkspaces, clearable, onClear }: {
  visible: boolean;
  onClose: () => void;
  filtering: PriorityFiltersState;
  view: PrioritiesViewPrefs;
  onChange: (patch: PrioritiesViewPatch) => void;
  counts: FacetCounts;
  showCounts: ShowCounts;
  people: readonly FilterPerson[];
  workspaces: PageControls['workspaces'];
  showWorkspaces: boolean;
  clearable: boolean;
  onClear: () => void;
}) {
  const { height } = useWindowDimensions();
  const show = { done: view.showDone, polish: view.showPolish };
  const sections = visible ? filterSheetSections({ show, showCounts, counts, filters: filtering.filters, hidden: filtering.hidden, people, workspaces, showWorkspaces }) : [];
  return (
    <BottomSheet visible={visible} onClose={onClose}>
      <RNView style={styles.sheetHead}>
        <RNText style={styles.sheetTitle}>Filter</RNText>
        {clearable && <ClearAll onPress={onClear} testID="priorities-filter-clear-all" />}
        <TouchableOpacity onPress={onClose} style={styles.done} accessibilityRole="button" testID="priorities-filter-done">
          <RNText style={styles.doneText}>Done</RNText>
        </TouchableOpacity>
      </RNView>
      <ScrollView style={{ maxHeight: height * 0.65 }} contentContainerStyle={styles.sheetBody} testID="priorities-filter-sheet">
        {sections.map((s) => (
          <RNView key={s.title} style={styles.sheetSection}>
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.sheetLabel}>{s.title.toUpperCase()}</RNText>
            {s.rows.map((r) => <FilterRow key={r.id} row={r} onPress={() => (r.show ? onChange(r.show) : filtering.set(r.patch))} />)}
          </RNView>
        ))}
      </ScrollView>
    </BottomSheet>
  );
}

function FilterRow({ row, onPress }: { row: FilterSheetRow; onPress: () => void }) {
  const Theme = useTheme();
  const m = row.mark;
  const mark = !m ? null
    : 'person' in m ? <OwnerFace row={{ owner: m.person.name, owner_image: m.person.image, mine: m.person.mine }} size={18} />
    : 'workspace' in m ? <WorkspaceMark workspace={m.workspace} size={14} />
    : MILESTONE_MARK[m.milestone] ?? <Feather name="edit" size={13} color={Theme.textMuted} />;
  return (
    <TouchableOpacity
      onPress={onPress}
      style={styles.option}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: row.checked }}
      accessibilityLabel={`${row.label}, ${row.count}`}
      testID={`priorities-filter-option-${row.id}`}
    >
      <Feather name={row.checked ? 'check-square' : 'square'} size={18} color={row.checked ? Theme.text : Theme.textDim} />
      {mark && <RNView style={styles.optionMark}>{mark}</RNView>}
      <RNText numberOfLines={1} style={[styles.optionLabel, row.count === 0 && !row.checked && { color: Theme.textDim }]}>{row.label}</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.optionCount}>{row.count}</RNText>
    </TouchableOpacity>
  );
}

/** The fade over one edge of the chip row, toward the page's background. */
function EdgeFade({ side }: { side: 'left' | 'right' }) {
  const Theme = useTheme();
  const id = `chipFade-${side}`;
  return (
    <RNView pointerEvents="none" style={[styles.fade, side === 'left' ? { left: 0 } : { right: 0 }]} testID={`priorities-chips-fade-${side}`}>
      <Svg width={FADE} height="100%">
        <Defs>
          <LinearGradient id={id} x1={side === 'left' ? '1' : '0'} y1="0" x2={side === 'left' ? '0' : '1'} y2="0">
            <Stop offset="0" stopColor={Theme.bg} stopOpacity={0} />
            <Stop offset="1" stopColor={Theme.bg} stopOpacity={1} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width={FADE} height="100%" fill={`url(#${id})`} />
      </Svg>
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 2 },
  search: { flex: 1, minWidth: 0, height: 44, flexDirection: 'row', alignItems: 'center', borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border, backgroundColor: Theme.bgAlt, marginRight: 4 },
  searchIcon: { marginLeft: 10 },
  // 16pt text: the phone never zooms on focus, and it reads at a glance.
  searchInput: { flex: 1, minWidth: 0, height: 44, paddingHorizontal: 8, fontSize: 16, color: Theme.text },
  searchClear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  icon: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', top: 4, right: 3, minWidth: 16, height: 16, borderRadius: 8, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center', backgroundColor: Theme.cyan },
  badgeText: { fontSize: 10, fontWeight: '700', color: Theme.bg, fontVariant: ['tabular-nums'] },
  dot: { position: 'absolute', top: 6, right: 6, width: 7, height: 7, borderRadius: 4, backgroundColor: Theme.cyan, borderWidth: 1, borderColor: Theme.bg },

  row2: { flexDirection: 'row', alignItems: 'center', gap: 4, marginBottom: 4 },
  chipsBox: { flex: 1, minWidth: 0 },
  chips: { alignItems: 'center', gap: 6 },
  chipPress: { minHeight: 44, justifyContent: 'center' },
  chip: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 30, paddingHorizontal: 11, borderRadius: 15, borderWidth: 1 },
  chipOn: { borderColor: Theme.border, backgroundColor: Theme.bgAlt },
  chipOff: { borderColor: Theme.textDim, borderStyle: 'dashed' },
  chipText: { fontSize: 12.5, fontWeight: '500', color: Theme.text },
  chipTextOff: { color: Theme.textMuted, textDecorationLine: 'line-through' },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 5, height: 30, paddingLeft: 9, paddingRight: 7, borderRadius: 5, borderWidth: 1, borderColor: Theme.text, backgroundColor: Theme.text },
  pillText: { fontSize: 12.5, fontWeight: '600', color: Theme.bg },
  clearAll: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  clearAllText: { fontSize: 13, fontWeight: '600', color: Theme.textMuted },
  fade: { position: 'absolute', top: 0, bottom: 0, width: FADE },

  sheetHead: { flexDirection: 'row', alignItems: 'center', gap: 4, marginBottom: 2 },
  sheetTitle: { flex: 1, fontSize: 16, fontWeight: '600', color: Theme.text },
  done: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  doneText: { fontSize: 15, fontWeight: '600', color: Theme.accent },
  // Clear of the scroll bar, which iOS draws over the counts' edge.
  sheetBody: { paddingRight: 10 },
  sheetSection: { paddingTop: 10 },
  sheetLabel: { fontSize: 10, fontWeight: '700', letterSpacing: 1.2, color: Theme.textDim, marginBottom: 2 },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 44 },
  optionMark: { width: 18, alignItems: 'center' },
  optionLabel: { flex: 1, minWidth: 0, fontSize: 15, color: Theme.text },
  optionCount: { fontSize: 13, color: Theme.textDim, fontVariant: ['tabular-nums'] },

  initial: { alignItems: 'center', justifyContent: 'center', backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.border },
  initialText: { fontWeight: '500', color: Theme.textMuted },
}));
