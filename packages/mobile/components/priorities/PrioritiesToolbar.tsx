// The phone Priorities list's controls (web's PrioritiesToolbar): one row,
// drawn as web draws its own after the inbox rail's header. Filter names what
// narrows or widens the list on its face ("‘eval’, You, Not Society Library")
// with one × that clears it all, search text and hidden workspaces included
// (web lib/priorityFilters filterTerms); with nothing on, it reads "Filter".
// It opens the Filter sheet: every facet with its faceted count, Workspace
// among them while the page holds more than one. Group and
// Sort are faces of their own (an icon, the choice's short name, a chevron)
// opening picker sheets. On the right, Search opens a field across the row,
// and View options (a sheet) holds one line per priority, Show completed,
// Expand completed and Collapse all; its dot says the view is off its default
// (web lib/priorityGlance viewOffDefault). When the row runs short, Group's
// name goes first, then Sort's, and the Filter face truncates last, measured
// (lib/prioritiesList faceWords). Every press is 44pt. Which controls show is
// web's lib/prioritySections pageControls; the filters ride
// clientState.ui.priorities_view through usePriorityFilters
// (hooks/usePriorityList) beside Group by and Compact, so they follow the
// person to every device.
// Also the marks the list's headings and rows share: a workspace's icon and
// a person's face.
import { memo, useCallback, useState, type ReactNode } from 'react';
import { Image, ScrollView, StyleSheet, TouchableOpacity, View as RNView, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import Svg, { Path } from 'react-native-svg';
import { Text as RNText, TextInput } from '@/components/Themed';
import { CHROME_FONT_CAP, mixHex, themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { GROUP_BY_LABEL, type GroupBy, type PageControls } from '@codecast/web/lib/prioritySections';
import { GROUP_SHORT, SORT_LABEL, SORT_SHORT, filterTerms, ownOnly, type FacetCounts, type FilterPerson, type ItemFacet, type PrioritySort, type StatusFacet } from '@codecast/web/lib/priorityFilters';
import { workspaceMarkOf } from '@codecast/web/store/priorityOrder';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import type { PrioritiesViewPatch, PrioritiesViewPrefs, PriorityFiltersState } from '@/hooks/usePriorityList';
import { TEAM_ICON_EMOJI } from '@/lib/teamIconEmoji';
import { viewOffDefault } from '@codecast/web/lib/priorityGlance';
import { CLEAR_ALL_FILTERS, faceWords, filterSheetSections, groupBySheet, sortSheet, viewOptionsSheet, type FilterSheetRow } from '@/lib/prioritiesList';
import { showActionSheet, shownPopup, usePopups } from '@/lib/popups';
import { BottomSheet } from '@/components/BottomSheet';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';
import { serverImageSource } from '@/lib/serverSources';
import { usePathname, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { PRIORITIES_PIN, togglePinnedTab } from '@/lib/tabPin';
import { goToTab } from '@/lib/tabNavigation';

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
    return <Image source={serverImageSource(row.owner_image)} style={box} accessibilityLabel={label} onError={() => setFailed(true)} />;
  }
  return (
    <RNView style={[styles.initial, box]} accessible accessibilityLabel={label}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.initialText, { fontSize: Math.round(size * 0.55) }]}>{row.owner.trim()[0]?.toUpperCase() || '?'}</RNText>
    </RNView>
  );
}

/** One size for every icon in the row; the faces' chevrons are a quieter mark beside them. */
const ICON = 15;
const CHEVRON = 12;
/** The visual face's height; its press reaches 44pt through hitSlop. */
const FACE_H = 32;
const FACE_SLOP = { top: (44 - FACE_H) / 2, bottom: (44 - FACE_H) / 2 };
const FACE_PAD = 8;
const FACE_GAP = 5;
/** A face's width with its icon and chevron alone; its words add FACE_GAP and their own width. */
const BARE_FACE = FACE_PAD * 2 + ICON + FACE_GAP + CHEVRON;
const CLEAR_W = 32;
const ICON_BUTTON = 44;
/** How far View options' 44pt press hangs past the content edge: its glyph's right edge sits on it. */
const EDGE_HANG = (ICON_BUTTON - ICON) / 2;
const ROW_GAP = 4;

/** web's lucide ArrowUpDown and ListFilter, stroked as Feather strokes its own, which have no such glyph. */
const GLYPHS = {
  sort: ['m21 16-4 4-4-4', 'M17 20V4', 'm3 8 4-4 4 4', 'M7 4v16'],
  filter: ['M3 6h18', 'M7 12h10', 'M10 18h4'],
} as const;
function Glyph({ name, color }: { name: keyof typeof GLYPHS; color: string }) {
  return (
    <Svg width={ICON} height={ICON} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      {GLYPHS[name].map((d) => <Path key={d} d={d} />)}
    </Svg>
  );
}

export function PrioritiesToolbar({ controls, view, groupBy, onChange, filtering, off, counts, people, folds }: {
  controls: PageControls;
  view: PrioritiesViewPrefs;
  /** The grouping the list draws (lib/prioritySections effectiveGroupBy). */
  groupBy: GroupBy;
  onChange: (patch: PrioritiesViewPatch) => void;
  /** The filters (hooks/usePriorityList usePriorityFiltersState). */
  filtering: PriorityFiltersState;
  /** The workspaces the list hides (web lib/priorityFilters effectiveHidden): none on a one-workspace page. */
  off: readonly string[];
  /** Each option's faceted count (web lib/priorityFilters facetCounts). */
  counts: FacetCounts;
  /** Everyone with a priority on the page, the viewer first. */
  people: FilterPerson[];
  /** Collapse all / Expand all in View options, while the list draws headings. */
  folds?: { allFolded: boolean; onToggle: () => void };
}) {
  const { filters, sort, set } = filtering;
  const [filterOpen, setFilterOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const closeSearch = useCallback(() => setSearching(false), []);
  // The picker sheet up now, so its face reads as open beneath it.
  const sheet = usePopups((s) => shownPopup(s)?.title);
  const terms = filterTerms({ q: filtering.text, filters, people, off, workspaces: controls.workspaces, own: filtering.own });
  const clear = () => set(ownOnly(filters, filtering.own) ? { ...CLEAR_ALL_FILTERS, people: filters.people } : CLEAR_ALL_FILTERS);
  const words = useFaceWords(terms, groupBy, sort, controls.showGroupBy);
  const pickGroupBy = () => showActionSheet('Group by', groupBySheet(controls.groupByOptions, groupBy, (g) => onChange({ group_by: g })));
  const pickSort = () => showActionSheet('Sort', sortSheet(sort, (s) => set({ sort: s })));
  const tabPin = useInboxStore((s) => s.clientState?.ui?.mobile_tab_session ?? null);
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  const router = useRouter();
  const onPinnedTab = usePathname() === '/pinned';
  const pin = {
    on: tabPin === PRIORITIES_PIN,
    onToggle: () => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      updateClientUI({ mobile_tab_session: togglePinnedTab(tabPin, PRIORITIES_PIN) });
      // Unpinned from its own tab, which leaves the bar: back to the inbox.
      if (onPinnedTab) goToTab(router, '/(tabs)/inbox');
    },
  };
  const pickView = () => showActionSheet('View options', viewOptionsSheet(view, onChange, folds, pin));
  return (
    <RNView testID="priorities-toolbar">
      <RNView style={styles.bar} onLayout={words.onBar}>
        {searching ? (
          <SearchField text={filtering.text} set={set} onDone={closeSearch} />
        ) : (
          <>
            <FilterFace terms={terms} open={filterOpen} onOpen={() => setFilterOpen(true)} onClear={clear} />
            {controls.showGroupBy && (
              <Face
                icon="layers"
                words={words.group ? GROUP_SHORT[groupBy] : null}
                open={sheet === 'Group by'}
                onPress={pickGroupBy}
                label={`Group by: ${GROUP_BY_LABEL[groupBy]}`}
                testID="priorities-group-by"
              />
            )}
            <Face
              icon="sort"
              words={words.sort ? SORT_SHORT[sort] : null}
              open={sheet === 'Sort'}
              onPress={pickSort}
              label={`Sort: ${SORT_LABEL[sort]}`}
              testID="priorities-sort"
            />
            <RNView style={styles.right}>
              <IconButton icon="search" onPress={() => setSearching(true)} label="Search priorities" testID="priorities-search-open" />
              <IconButton icon="sliders" onPress={pickView} label="View options" open={sheet === 'View options'} dot={viewOffDefault(view)} testID="priorities-view-options" />
            </RNView>
          </>
        )}
      </RNView>
      {words.measure}
      <FilterSheet
        visible={filterOpen}
        onClose={() => setFilterOpen(false)}
        filtering={filtering}
        counts={counts}
        people={people}
        workspaces={controls.workspaces}
        showWorkspaces={controls.showChips}
        clearable={terms.length > 0}
        onClear={clear}
      />
    </RNView>
  );
}

/**
 * Which faces keep their words: each face's words measured as drawn (an
 * invisible copy beside the row) against the row's own width, so it holds on
 * every phone and text size (lib/prioritiesList faceWords).
 */
function useFaceWords(terms: readonly string[], groupBy: GroupBy, sort: PrioritySort, hasGroup: boolean) {
  const [bar, setBar] = useState(0);
  const [w, setW] = useState({ filter: 0, group: 0, sort: 0 });
  const take = (k: keyof typeof w) => (e: LayoutChangeEvent) => {
    const v = Math.ceil(e.nativeEvent.layout.width);
    setW((p) => (p[k] === v ? p : { ...p, [k]: v }));
  };
  const filtered = terms.length > 0;
  const filter = filtered ? FACE_PAD + ICON + FACE_GAP + w.filter + CLEAR_W : BARE_FACE + FACE_GAP + w.filter;
  const faces = hasGroup ? 3 : 2;
  // The faces, a gap after each (the last before the right pair), the one inside the right pair, and its two icon buttons (the row's width already holds the hang past each edge).
  const room = bar - 2 * ICON_BUTTON - ROW_GAP * (faces + 1);
  const fit = bar === 0 ? { group: true, sort: true } : faceWords({
    room,
    filter,
    group: hasGroup ? BARE_FACE + FACE_GAP + w.group : 0,
    groupBare: hasGroup ? BARE_FACE : 0,
    sort: BARE_FACE + FACE_GAP + w.sort,
    sortBare: BARE_FACE,
  });
  const measure = (
    <RNView pointerEvents="none" style={styles.measure} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.faceText} onLayout={take('filter')}>{filtered ? terms.join(', ') : 'Filter'}</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.faceText} onLayout={take('group')}>{GROUP_SHORT[groupBy]}</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.faceText} onLayout={take('sort')}>{SORT_SHORT[sort]}</RNText>
    </RNView>
  );
  return { ...fit, measure, onBar: (e: LayoutChangeEvent) => { const v = Math.floor(e.nativeEvent.layout.width); setBar((b) => (b === v ? b : v)); } };
}

/**
 * Filter's face (web's FilterMenu trigger): the terms by name while any is
 * on, truncated, with one × that clears them all; else "Filter" and a
 * chevron. Filled while anything is on or its sheet is up.
 */
function FilterFace({ terms, open, onOpen, onClear }: { terms: readonly string[]; open: boolean; onOpen: () => void; onClear: () => void }) {
  const Theme = useTheme();
  const filtered = terms.length > 0;
  const text = filtered ? terms.join(', ') : 'Filter';
  const color = filtered || open ? Theme.text : Theme.textMuted;
  return (
    <RNView style={styles.filterWrap}>
      <TouchableOpacity
        onPress={onOpen}
        hitSlop={FACE_SLOP}
        style={[styles.face, styles.filterFace, (filtered || open) && styles.fill, filtered && styles.joinedLeft]}
        accessibilityRole="button"
        accessibilityLabel={filtered ? `Filter: ${text}` : 'Filter'}
        testID="priorities-filter"
      >
        <Glyph name="filter" color={color} />
        <RNText numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.faceText, styles.filterText, { color }]} testID="priorities-filter-face-text">{text}</RNText>
        {!filtered && <Feather name="chevron-down" size={CHEVRON} color={color} style={styles.chevron} />}
      </TouchableOpacity>
      {filtered && (
        <TouchableOpacity
          onPress={onClear}
          // 44pt wide: its last 8pt of reach lie over the face's ellipsis, never under the Group face beside it.
          hitSlop={{ ...FACE_SLOP, left: 44 - CLEAR_W - ROW_GAP, right: ROW_GAP }}
          style={[styles.clear, styles.fill]}
          accessibilityRole="button"
          accessibilityLabel="Clear filter"
          testID="priorities-clear-filter"
        >
          <Feather name="x" size={ICON} color={Theme.textMuted} />
        </TouchableOpacity>
      )}
    </RNView>
  );
}

/** Group's or Sort's face (web's GroupMenu and SortMenu triggers): its icon, the choice's short name while there is room, a chevron. */
function Face({ icon, words, open, onPress, label, testID }: { icon: 'layers' | 'sort'; words: string | null; open: boolean; onPress: () => void; label: string; testID: string }) {
  const Theme = useTheme();
  const color = open ? Theme.text : Theme.textMuted;
  return (
    <TouchableOpacity onPress={onPress} hitSlop={FACE_SLOP} style={[styles.face, open && styles.fill]} accessibilityRole="button" accessibilityLabel={label} testID={testID}>
      {icon === 'sort' ? <Glyph name="sort" color={color} /> : <Feather name={icon} size={ICON} color={color} />}
      {words != null && <RNText numberOfLines={1} maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.faceText, { color }]} testID={`${testID}-words`}>{words}</RNText>}
      <Feather name="chevron-down" size={CHEVRON} color={color} style={styles.chevron} />
    </TouchableOpacity>
  );
}

/** Search and View options: a 44pt press around a face the faces' size, the dot on its corner when the view is off its default. */
function IconButton({ icon, onPress, label, open, dot, testID }: { icon: 'search' | 'sliders'; onPress: () => void; label: string; open?: boolean; dot?: boolean; testID: string }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onPress} style={styles.iconButton} accessibilityRole="button" accessibilityLabel={label} testID={testID}>
      <RNView style={[styles.iconFace, open && styles.fill]}>
        <Feather name={icon} size={ICON} color={open ? Theme.text : Theme.textMuted} />
        {dot && <RNView style={styles.dot} testID={`${testID}-dot`} />}
      </RNView>
    </TouchableOpacity>
  );
}

/**
 * The search field, across the row while it is open: its text is the
 * screen's own (no store write per key), and the list filters on it a beat
 * behind. Search or leaving it closes it, its text staying on the Filter
 * face; × clears it and closes it. Memoized, so only a change of its text
 * renders it.
 */
const SearchField = memo(function SearchField({ text, set, onDone }: { text: string; set: PriorityFiltersState['set']; onDone: () => void }) {
  const Theme = useTheme();
  return (
    <RNView style={[styles.search, styles.fill]}>
      <Feather name="search" size={ICON} color={Theme.textMuted} style={styles.searchIcon} />
      <TextInput
        value={text}
        onChangeText={(q) => set({ q })}
        autoFocus
        onBlur={onDone}
        onSubmitEditing={onDone}
        placeholder="Search priorities"
        placeholderTextColor={Theme.textDim}
        accessibilityLabel="Search priorities"
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        returnKeyType="search"
        style={styles.searchInput}
        testID="priorities-search"
      />
      <TouchableOpacity onPress={() => { set({ q: '' }); onDone(); }} style={styles.searchClear} accessibilityRole="button" accessibilityLabel="Clear search" testID="priorities-search-clear">
        <Feather name="x" size={ICON} color={Theme.textMuted} />
      </TouchableOpacity>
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

/** An item state's mark in the Filter sheet: a session's for the three a session can be in, a task's open disc for Not started. */
const ITEM_MARK: Record<ItemFacet, ReactNode> = {
  needs_you: <SessionStatusMark status="needs_you" size={13} />,
  working: <SessionStatusMark status="working" size={13} />,
  idle: <SessionStatusMark status="idle" size={13} />,
  unstarted: <TaskStatusMark status="open" size={13} />,
};

/** Each status as the page draws it (web's STATUS_MARK): an active priority's cyan rank square, the timeline's check, the folds' session marks. */
function StatusMark({ status }: { status: StatusFacet }) {
  const Theme = useTheme();
  if (status === 'active') return <RNView style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: Theme.cyan }} />;
  if (status === 'completed') return <Feather name="check" size={13} color={Theme.green} />;
  return <SessionStatusMark status={status === 'set_aside' ? 'stashed' : 'idle'} size={13} />;
}

/**
 * Filter (web's FilterMenu) as a sheet: Workspace, Status, Items, More
 * and Person, checkbox rows with each option's count on the right
 * (lib/prioritiesList filterSheetSections). It stays up while several are
 * picked; Clear all and Done at its head.
 */
function FilterSheet({ visible, onClose, filtering, counts, people, workspaces, showWorkspaces, clearable, onClear }: {
  visible: boolean;
  onClose: () => void;
  filtering: PriorityFiltersState;
  counts: FacetCounts;
  people: readonly FilterPerson[];
  workspaces: PageControls['workspaces'];
  showWorkspaces: boolean;
  clearable: boolean;
  onClear: () => void;
}) {
  const { height } = useWindowDimensions();
  const sections = visible ? filterSheetSections({ counts, filters: filtering.filters, hidden: filtering.hidden, people, workspaces, showWorkspaces }) : [];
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
            {s.rows.map((r) => <FilterRow key={r.id} row={r} onPress={() => filtering.set(r.patch)} />)}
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
    : 'status' in m ? <StatusMark status={m.status} />
    : 'more' in m ? <Feather name={m.more === 'plan' ? 'map' : 'flag'} size={13} color={m.more === 'plan' ? Theme.violet : Theme.orange} />
    : ITEM_MARK[m.item];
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

const styles = themedStyles((Theme) => StyleSheet.create({
  // The row hangs past the content edges by the faces' own padding, so the first and last icons line up with the list's edges.
  bar: { flexDirection: 'row', alignItems: 'center', gap: ROW_GAP, minHeight: 44, marginLeft: -FACE_PAD, marginRight: -EDGE_HANG },
  // Pushed right by an auto margin, not a growing spacer: a spacer's share made Yoga truncate the Filter face with room to spare.
  right: { flexDirection: 'row', alignItems: 'center', gap: ROW_GAP, marginLeft: 'auto', flexShrink: 0 },
  measure: { position: 'absolute', top: 0, left: 0, opacity: 0, alignItems: 'flex-start' },
  // web's faces: quiet text, a soft fill while on or open, no border.
  fill: { backgroundColor: mixHex(Theme.text, 7, Theme.bg) },
  face: { flexDirection: 'row', alignItems: 'center', gap: FACE_GAP, height: FACE_H, paddingHorizontal: FACE_PAD, borderRadius: 8, flexShrink: 0 },
  faceText: { fontSize: 13, fontWeight: '500', color: Theme.textMuted },
  chevron: { opacity: 0.6 },
  filterWrap: { flexDirection: 'row', alignItems: 'center', flexShrink: 1, minWidth: 0 },
  filterFace: { flexShrink: 1, minWidth: 0 },
  filterText: { flexShrink: 1, minWidth: 0 },
  // Joined to its ×, which carries the right-hand space.
  joinedLeft: { borderTopRightRadius: 0, borderBottomRightRadius: 0, paddingRight: 0 },
  clear: { width: CLEAR_W, height: FACE_H, alignItems: 'center', justifyContent: 'center', borderTopRightRadius: 8, borderBottomRightRadius: 8 },
  iconButton: { width: ICON_BUTTON, height: ICON_BUTTON, alignItems: 'center', justifyContent: 'center' },
  iconFace: { width: FACE_H, height: FACE_H, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  dot: { position: 'absolute', top: 3, right: 3, width: 7, height: 7, borderRadius: 4, backgroundColor: Theme.cyan, borderWidth: 1, borderColor: Theme.bg },
  search: { flex: 1, minWidth: 0, height: 38, flexDirection: 'row', alignItems: 'center', borderRadius: 8, marginRight: EDGE_HANG - FACE_PAD },
  searchIcon: { marginLeft: 10 },
  // 16pt text: the phone never zooms on focus, and it reads at a glance.
  searchInput: { flex: 1, minWidth: 0, height: 38, paddingHorizontal: 8, fontSize: 16, color: Theme.text },
  searchClear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  clearAll: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  clearAllText: { fontSize: 13, fontWeight: '600', color: Theme.textMuted },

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
