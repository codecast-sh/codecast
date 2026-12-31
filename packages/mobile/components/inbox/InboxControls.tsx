import { useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, TouchableOpacity, View, useWindowDimensions, type LayoutChangeEvent, type StyleProp, type TextStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Feather from '@expo/vector-icons/Feather';
import Ionicons from '@expo/vector-icons/Ionicons';
import * as Haptics from 'expo-haptics';
import { Text } from '@/components/Themed';
import { themedStyles, useTheme } from '@/constants/Theme';
import { labelHexColor } from '@/lib/labelColors';
import { useAnyWorkspaceFeatureState } from '@/lib/teamFeatures';
import {
  useInboxStore, chipBucketFilters, chipProjectFilters, sortLabels, priorityRankOfFromState, cardPriorityRankOf, resolveSubagentRows,
  type InboxSession,
} from '@codecast/web/store/inboxStore';
import { arrangeHasDirection, resolveInboxArrange, resolveNoProjectGrouping } from '@codecast/web/store/inboxArrange';
import type { InboxGroup, InboxSort } from '@codecast/web/store/clientPrefsTypes';
import { projectAxisLabel, projectAxisNoun, workspaceChipName, workspaceRefOfChipKey } from '@codecast/web/store/workProjects';
import { clickBucketChip, clickProjectChip } from '@codecast/web/store/chipFilterClicks';
import { resolveCardBars } from '@codecast/web/lib/uiPrefDefaults';
import { countFilterMatches } from '@codecast/web/store/filterPreview';
import { filterFace } from '@codecast/web/store/filterFace';
import { clearFilter, filterMenuSections, filterOn, filterShown, filterSig, type FilterMenuRow } from '@/lib/inboxFilterMenu';
import { badgeFit, nameFloor, nameMinWidth } from '@/lib/titleFit';
import { DecisionsBadge } from '@/components/decisions/DecisionsBadge';

const TITLE_GAP = 7;

type Glyph = keyof typeof Feather.glyphMap;
type RosterDevice = { device_id: string; name?: string; hostname?: string };
const store = () => useInboxStore.getState();

/** The machines in the viewer's roster by id: the only ones the inbox can name. */
export function useRosterMachines(): ReadonlyMap<string, RosterDevice> {
  const sig = useInboxStore((s) => ((s.machineRoster ?? []) as RosterDevice[]).map((d) => `${d.device_id}:${d.name ?? ''}:${d.hostname ?? ''}`).join('|'));
  return useMemo(
    () => new Map(((useInboxStore.getState().machineRoster ?? []) as RosterDevice[]).map((d) => [d.device_id, d])),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sig is the wake; the body reads the roster it digests
    [sig],
  );
}

/** A project-axis key as the desktop names it: a workspace, project,
 *  machine, Top N, or the folder name it already is. */
export function useAxisKeyName(): (key: string) => string {
  const projects = useInboxStore((s) => s.projects);
  const teams = useInboxStore((s) => s.teams);
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const machines = useRosterMachines();
  return (key) => projectAxisLabel(
    key,
    projects,
    (id) => machines.get(id) as never,
    (k) => workspaceChipName(k, teams as never, viewerId, useInboxStore.getState().sessions as never),
  );
}

/** The filter's name and mark as the title shows it (store/filterFace, the
 *  desktop's rule): the team scope while it is on, each term by name, a lone
 *  live label by its colour, else the first term's kind. Null while no filter
 *  is on. */
export function useFilterFace(): { name: string; label?: string; axisKey?: string } | null {
  const buckets = useInboxStore((s) => s.buckets);
  useInboxStore((s) => filterSig(s as never)); // every term, exclusion and path
  useInboxStore((s) => filterShown(s as never).join('|')); // the team scope
  const nameOf = useAxisKeyName();
  const st = useInboxStore.getState();
  const face = filterFace(chipProjectFilters(st), chipBucketFilters(st), { axis: nameOf, noun: projectAxisNoun, label: (id) => buckets[id]?.name }, filterShown(st as never));
  return face && { name: face.text, label: face.label, axisKey: face.axisKey };
}

/** What a filter is, as a mark: a label's colour square, else its kind's
 *  glyph (a team or personal workspace, a project, folder, machine or Top N). */
export function FilterMark({ axisKey, label, size = 15 }: { axisKey?: string; label?: string; size?: number }) {
  const Theme = useTheme();
  if (label !== undefined) {
    const side = Math.round(size * 0.6);
    return <View style={{ width: side, height: side, borderRadius: 2, backgroundColor: labelHexColor(label) }} />;
  }
  if (!axisKey) return <Ionicons name="filter" size={size} color={Theme.textMuted} />;
  const kind = projectAxisNoun(axisKey);
  const glyph: Glyph = kind === 'workspace' ? (workspaceRefOfChipKey(axisKey)?.kind === 'user' ? 'lock' : 'users')
    : kind === 'project' ? 'trello' : kind === 'machine' ? 'monitor' : kind === 'priority' ? 'target' : 'folder';
  return <Feather name={glyph} size={size} color={Theme.textMuted} />;
}

/** A menu anchored under the control that opened it, kept on screen and
 *  above the tab bar; it scrolls when it outgrows that. */
function Dropdown({ anchor, open, onClose, align = 'left', width = 290, children }: {
  anchor: RefObject<View | null>; open: boolean; onClose: () => void; align?: 'left' | 'right'; width?: number; children: ReactNode;
}) {
  const { width: screenW, height: screenH } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [at, setAt] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const measure = () => anchor.current?.measureInWindow((x, y, w, h) => setAt({ x, y, w, h }));
  const w = Math.min(width, screenW - 16);
  const top = at ? at.y + at.h + 6 : 0;
  // The tab bar's height above the home indicator.
  const bottomGap = insets.bottom + 56;
  const left = at ? (align === 'right' ? at.x + at.w - w : at.x) : 0;
  return (
    <Modal visible={open} transparent statusBarTranslucent animationType="fade" onShow={measure} onRequestClose={onClose} supportedOrientations={['portrait', 'landscape']}>
      <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close menu" />
      {at && (
        <View style={[styles.menu, { top, width: w, maxHeight: Math.max(160, screenH - top - bottomGap), left: Math.max(8, Math.min(left, screenW - w - 8)) }]}>
          <ScrollView bounces={false} contentContainerStyle={styles.menuContent} testID="inbox-dropdown">{children}</ScrollView>
        </View>
      )}
    </Modal>
  );
}

function Heading({ children }: { children: string }) {
  return <Text style={styles.heading} accessibilityRole="header">{children}</Text>;
}

function Row({ mark, name, count, selected, check, onPress }: { mark?: ReactNode; name: string; count?: number; selected?: boolean; check?: boolean; onPress: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={[styles.row, selected && styles.rowSelected]} onPress={onPress} activeOpacity={0.6} accessibilityRole="button" accessibilityLabel={name} accessibilityState={{ selected: !!(selected || check) }}>
      <View style={styles.mark}>{mark}</View>
      <Text style={[styles.rowName, (selected || check) && styles.rowNameSelected]} numberOfLines={1}>{name}</Text>
      {count !== undefined && <Text style={styles.rowCount}>{count}</Text>}
      {check !== undefined && <Feather name="check" size={15} color={check ? Theme.text : 'transparent'} />}
    </TouchableOpacity>
  );
}

function Fold({ open, label, onPress }: { open: boolean; label: string; onPress: () => void }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity style={styles.fold} onPress={onPress} activeOpacity={0.6} accessibilityRole="button">
      <View style={styles.mark}><Feather name={open ? 'chevron-down' : 'chevron-right'} size={14} color={Theme.textMuted0} /></View>
      <Text style={styles.foldText}>{label}</Text>
    </TouchableOpacity>
  );
}

/** A control on the bar: its icon, then its value and ⌄ when it has one. */
/** A control's face: icon, value, ⌄. `bare` drops the value and keeps the ⌄. */
function Control({ innerRef, icon, value, bare, active, onPress, label, compact }: {
  innerRef?: RefObject<View | null>; icon: (color: string) => ReactNode; value?: string; bare?: boolean; active?: boolean; onPress: () => void; label: string; compact?: boolean;
}) {
  const Theme = useTheme();
  return (
    <View ref={innerRef} collapsable={false} style={styles.controlWrap}>
      <TouchableOpacity
        style={[styles.control, compact && styles.controlCompact, active && styles.controlActive]}
        onPress={() => { void Haptics.selectionAsync(); onPress(); }}
        activeOpacity={0.6}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: !!active }}
      >
        {icon(active ? Theme.text : Theme.textMuted)}
        {value !== undefined && !bare && <Text style={[styles.controlValue, compact && styles.controlValueCompact]} numberOfLines={1}>{value}</Text>}
        {value !== undefined && <Feather name="chevron-down" size={13} color={Theme.textMuted0} />}
      </TouchableOpacity>
    </View>
  );
}

const GROUP: Record<InboxGroup, { label: string; glyph: Glyph }> = {
  none: { label: 'None', glyph: 'square' },
  status: { label: 'Status', glyph: 'list' },
  bucket: { label: 'Label', glyph: 'tag' },
  plan: { label: 'Plan', glyph: 'map' },
  project: { label: 'Project', glyph: 'trello' },
  goal: { label: 'Goal', glyph: 'flag' },
  reports: { label: 'Reports', glyph: 'share-2' },
  trigger: { label: 'Trigger', glyph: 'zap' },
  machine: { label: 'Machine', glyph: 'monitor' },
  browser: { label: 'Browser', glyph: 'globe' },
};
const SORT: Record<InboxSort, { label: string; short: string; glyph: Glyph }> = {
  recent: { label: 'Recent activity', short: 'Recent', glyph: 'clock' },
  created: { label: 'Date created', short: 'Created', glyph: 'calendar' },
  priority: { label: 'Priority', short: 'Priority', glyph: 'target' },
};

/** The title while a filter or the Favorites shelf is on: its mark, name,
 *  count and ⊗. Under a term the count is the shared countFilterMatches over
 *  `countRows`, the same call each Filter menu row makes; with the team scope
 *  alone, no term narrows the list, so it is the list's own count. */
export function FilterTitle({ countRows, bucketByConv, subsByParent, listCount, favoritesCount, searching, badge, onPress, titleStyle, countStyle }: {
  countRows: readonly InboxSession[];
  bucketByConv: Record<string, string | undefined>;
  subsByParent: ReadonlyMap<string, readonly InboxSession[]>;
  listCount: number;
  favoritesCount: number;
  searching: boolean;
  /** Whether the decisions badge sits beside the title. */
  badge: boolean;
  onPress?: () => void;
  titleStyle: StyleProp<TextStyle>;
  countStyle: StyleProp<TextStyle>;
}) {
  const Theme = useTheme();
  const face = useFilterFace();
  const filterKey = useInboxStore((s) => filterSig(s as never));
  const terms = useInboxStore((s) => !!s.activeBucketFilter || !!s.activeProjectFilter);
  const count = useMemo(
    () => (!face ? favoritesCount : terms ? countFilterMatches([...countRows], store() as never, bucketByConv, subsByParent) : listCount),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- filterKey wakes on every filter change
    [face, terms, filterKey, countRows, bucketByConv, subsByParent, listCount, favoritesCount],
  );
  const clear = () => {
    void Haptics.selectionAsync();
    if (face) clearFilter();
    else store().setShowFavorites(false);
  };
  // What gives way when the header is narrow (lib/titleFit), from the drawn
  // widths: a hidden copy of the title, the name's floor and both badges.
  const name = face ? face.name : 'Favorites';
  const [w, setW] = useState<Record<string, number>>({});
  const measure = (k: string) => (e: LayoutChangeEvent) => {
    const v = Math.ceil(e.nativeEvent.layout.width);
    setW((p) => (p[k] === v ? p : { ...p, [k]: v }));
  };
  const fit = badge && w.room && w.title && w.badge && w.short ? badgeFit(w.room, w.title, { full: w.badge, count: w.short }, TITLE_GAP) : 'none';
  const countText = !searching && <Text style={countStyle}>{count}</Text>;
  return (
    <View style={styles.filterTitle} onLayout={measure('room')}>
      <View style={styles.measure} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={styles.measureRow} onLayout={measure('title')}>
          <View style={styles.markBox} /><Text style={titleStyle} onLayout={measure('name')}>{name}</Text>{countText}<View style={styles.clearBox} />
        </View>
        <Text style={titleStyle} onLayout={measure('floor')}>{nameFloor(name)}</Text>
        {badge && <DecisionsBadge onLayout={measure('badge')} />}
        {badge && <DecisionsBadge short onLayout={measure('short')} />}
      </View>
      {face ? <FilterMark axisKey={face.axisKey} label={face.label} size={16} /> : <Feather name="star" size={16} color={Theme.textMuted} />}
      <Text style={[titleStyle, styles.shrink, { minWidth: w.room && w.title && w.name && w.floor ? nameMinWidth(w.room, w.title, w.name, w.floor) : 0 }]} numberOfLines={1} onPress={onPress}>{name}</Text>
      {countText}
      <TouchableOpacity onPress={clear} hitSlop={10} accessibilityLabel={face ? 'Clear filter' : 'Leave favorites'}>
        <Feather name="x-circle" size={17} color={Theme.textMuted0} />
      </TouchableOpacity>
      {fit !== 'none' && <DecisionsBadge short={fit === 'count'} />}
    </View>
  );
}

/** The inbox's control row, the desktop rail header's: Filter, Group, Sort,
 *  then how cards show (⋯). Each opens a dropdown under it. `groups` and
 *  `sorts` are what the workspace offers (store/inboxArrange
 *  inboxArrangeOptions); `countRows` the cards the Filter counts. */
export function InboxControls({ groups, sorts, countRows, bucketByConv, subsByParent, compact = false }: {
  groups: readonly InboxGroup[];
  sorts: readonly InboxSort[];
  countRows: readonly InboxSession[];
  bucketByConv: Record<string, string | undefined>;
  subsByParent: ReadonlyMap<string, readonly InboxSession[]>;
  compact?: boolean;
}) {
  const Theme = useTheme();
  const group = useInboxStore((s) => resolveInboxArrange(s).group);
  const sort = useInboxStore((s) => resolveInboxArrange(s).sort);
  const oldestFirst = useInboxStore((s) => resolveInboxArrange(s).oldestFirst);
  const noProject = useInboxStore((s) => resolveNoProjectGrouping(s.clientState?.ui));
  const filtered = useInboxStore((s) => filterOn(s as never));
  const showFavorites = useInboxStore((s) => s.showFavorites);
  const subagentRows = useInboxStore((s) => resolveSubagentRows(s.clientState?.ui));
  const cardBars = useInboxStore((s) => resolveCardBars(s.clientState?.ui as never));
  const filterRef = useRef<View>(null);
  const groupRef = useRef<View>(null);
  const sortRef = useRef<View>(null);
  const optionsRef = useRef<View>(null);
  const [open, setOpen] = useState<'filter' | 'group' | 'sort' | 'options' | null>(null);
  const close = () => setOpen(null);
  const pick = (apply: () => void) => { void Haptics.selectionAsync(); apply(); close(); };
  const muted = (g: Glyph) => <Feather name={g} size={15} color={Theme.textMuted} />;
  const timeSort = arrangeHasDirection({ group, sort });
  // The desktop rail's squeeze (hooks/useRailHead): when the row is wider
  // than the bar, it first tightens (the side panel's compact faces), then
  // Group and Sort drop their values to icon + ⌄, before anything clips.
  // Widths come from hidden copies of the row at each size.
  const [w, setW] = useState<{ room?: number; full?: number; tight?: number }>({});
  const put = (k: 'room' | 'full' | 'tight') => (e: LayoutChangeEvent) => {
    const v = k === 'room' ? Math.floor(e.nativeEvent.layout.width) : Math.ceil(e.nativeEvent.layout.width);
    setW((p) => (p[k] === v ? p : { ...p, [k]: v }));
  };
  const fits = (k: 'full' | 'tight') => w.room === undefined || (w[k] !== undefined && w[k] <= w.room);
  const size = !compact && fits('full') ? 'full' : fits('tight') ? 'tight' : 'bare';
  const row = (live: boolean, at: 'full' | 'tight' | 'bare') => {
    const c = at !== 'full';
    const bare = at === 'bare';
    return (
      <>
        <Control innerRef={live ? filterRef : undefined} compact={c} icon={(col) => <Ionicons name="filter" size={14} color={col} />} value="Filter" active={filtered} onPress={() => setOpen('filter')} label={filtered ? 'Filter, on' : 'Filter'} />
        {/* The Favorites shelf has its own layout (by folder), as on the desktop. */}
        {!showFavorites && <Control innerRef={live ? groupRef : undefined} compact={c} bare={bare} icon={(col) => <Feather name="layers" size={13} color={col} />} value={group === 'none' ? 'No groups' : GROUP[group].label} onPress={() => setOpen('group')} label="Group by" />}
        {!showFavorites && <Control innerRef={live ? sortRef : undefined} compact={c} bare={bare} icon={(col) => <Ionicons name="swap-vertical" size={14} color={col} />} value={SORT[sort].short} onPress={() => setOpen('sort')} label="Sort by" />}
        <View style={live ? styles.spacer : undefined} />
        <Control innerRef={live ? optionsRef : undefined} compact={c} icon={(col) => <Feather name="more-horizontal" size={16} color={col} />} active={showFavorites} onPress={() => setOpen('options')} label="View options" />
      </>
    );
  };

  return (
    <View style={[styles.bar, size !== 'full' && styles.barCompact]} testID="inbox-controls" onLayout={put('room')}>
      <View style={styles.measure} pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {!compact && <View style={styles.measureBar} onLayout={put('full')}>{row(false, 'full')}</View>}
        <View style={[styles.measureBar, styles.barCompact]} onLayout={put('tight')}>{row(false, 'tight')}</View>
      </View>
      {row(true, size)}

      <Dropdown anchor={filterRef} open={open === 'filter'} onClose={close}>
        <FilterMenu countRows={countRows} bucketByConv={bucketByConv} subsByParent={subsByParent} onPicked={close} />
      </Dropdown>

      <Dropdown anchor={groupRef} open={open === 'group'} onClose={close} width={230}>
        <Heading>Group by</Heading>
        {groups.map((g) => (
          <Row key={g} mark={muted(GROUP[g].glyph)} name={GROUP[g].label} check={group === g} onPress={() => pick(() => store().setInboxGroup(g))} />
        ))}
        {group === 'project' && <View style={styles.sep} />}
        {group === 'project' && <Heading>No project</Heading>}
        {group === 'project' && ([['folder', 'By folder', 'folder'], ['together', 'Together', 'layers']] as const).map(([v, l, g]) => (
          <Row key={v} mark={muted(g)} name={l} check={noProject === v} onPress={() => pick(() => store().setInboxNoProject(v))} />
        ))}
      </Dropdown>

      <Dropdown anchor={sortRef} open={open === 'sort'} onClose={close} width={230}>
        <Heading>Sort by</Heading>
        {sorts.map((o) => (
          <Row key={o} mark={muted(SORT[o].glyph)} name={SORT[o].label} check={sort === o} onPress={() => pick(() => store().setInboxSort(o))} />
        ))}
        {timeSort && <View style={styles.sep} />}
        {timeSort && [false, true].map((oldest) => (
          <Row key={String(oldest)} mark={muted(oldest ? 'arrow-up' : 'arrow-down')} name={oldest ? 'Oldest first' : 'Newest first'} check={oldest === oldestFirst} onPress={() => pick(() => store().setInboxOldestFirst(oldest))} />
        ))}
      </Dropdown>

      <Dropdown anchor={optionsRef} open={open === 'options'} onClose={close} align="right" width={260}>
        <Row mark={muted('star')} name="Favorites only" check={showFavorites} onPress={() => pick(() => store().setShowFavorites(!showFavorites))} />
        <Heading>Subagents on cards</Heading>
        {([['rows', 'A row each', 'list'], ['full', 'A card each', 'layers'], ['hidden', 'Hidden', 'eye-off']] as const).map(([v, l, g]) => (
          <Row key={v} mark={muted(g)} name={l} check={subagentRows === v} onPress={() => pick(() => store().updateClientUI({ subagent_rows: v } as never))} />
        ))}
        <Heading>Triggers and runs on cards</Heading>
        {([['strip', 'One line', 'minus'], ['full', 'A row each', 'list'], ['hidden', 'Hidden', 'eye-off']] as const).map(([v, l, g]) => (
          <Row key={v} mark={muted(g)} name={l} check={cardBars === v} onPress={() => pick(() => store().updateClientUI({ card_bars: v } as never))} />
        ))}
      </Dropdown>
    </View>
  );
}

/** The desktop Filter menu's lists, one pick at a time: a pick replaces the
 *  whole filter (the plain-click path) and closes the menu; the title then
 *  names it. Each count is the cards the list holds after that pick. */
function FilterMenu({ countRows, bucketByConv, subsByParent, onPicked }: {
  countRows: readonly InboxSession[];
  bucketByConv: Record<string, string | undefined>;
  subsByParent: ReadonlyMap<string, readonly InboxSession[]>;
  onPicked: () => void;
}) {
  const Theme = useTheme();
  const buckets = useInboxStore((s) => s.buckets);
  const teams = useInboxStore((s) => s.teams);
  const viewerId = useInboxStore((s) => s.currentUser?._id);
  const filtered = useInboxStore((s) => filterOn(s as never));
  const teamScope = useInboxStore((s) => s.clientState?.ui?.inbox_scope === 'team');
  const topNOn = useAnyWorkspaceFeatureState('priorities') === true;
  const machines = useRosterMachines();
  const nameOf = useAxisKeyName();
  const [allFolders, setAllFolders] = useState(false);
  const [showEmpty, setShowEmpty] = useState(false);
  const sections = useMemo(() => {
    const st = useInboxStore.getState();
    return filterMenuSections({
      state: st as never,
      countRows,
      bucketByConv,
      subsByParent,
      labels: sortLabels(st.buckets),
      namedMachine: (id) => machines.has(id),
      priorityRankOf: topNOn ? cardPriorityRankOf(priorityRankOfFromState(st as never), subsByParent as never) : undefined,
      allFolders,
      showEmptyLabels: showEmpty,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- teams and viewerId wake it; the body reads both off the store
  }, [countRows, bucketByConv, machines, topNOn, subsByParent, allFolders, showEmpty, teams, viewerId]);
  const pick = (apply: () => void) => { void Haptics.selectionAsync(); apply(); onPicked(); };
  const rowOf = (r: FilterMenuRow) => {
    const isLabel = r.term.axis === 'label';
    const name = isLabel ? buckets[r.term.id]?.name ?? 'Deleted label' : nameOf(r.term.id);
    return (
      <Row
        key={`${r.term.axis}:${r.term.id}`}
        mark={isLabel ? <FilterMark label={buckets[r.term.id]?.name} /> : <FilterMark axisKey={r.term.id} />}
        name={name}
        count={r.count}
        selected={r.selected}
        onPress={() => pick(() => (isLabel ? clickBucketChip(r.term.id) : clickProjectChip(r.term.id, r.term.path ?? null)))}
      />
    );
  };

  return (
    <>
      <Row
        mark={<Feather name="inbox" size={15} color={Theme.textMuted} />}
        name="All sessions"
        selected={!filtered}
        onPress={() => pick(clearFilter)}
      />
      <Heading>Show</Heading>
      <Row
        mark={<Feather name="users" size={15} color={Theme.textMuted} />}
        name="Team's sessions"
        check={teamScope}
        onPress={() => { void Haptics.selectionAsync(); store().updateClientUI({ inbox_scope: teamScope ? 'mine' : 'team' } as never); }}
      />
      {sections.map((section) => (
        <View key={section.heading}>
          <Heading>{section.heading}</Heading>
          {section.rows.map(rowOf)}
          {section.heading === 'Folders' && (section.more || allFolders) && (
            <Fold open={allFolders} label={allFolders ? 'Fewer folders' : `All folders… (${section.more})`} onPress={() => setAllFolders((o) => !o)} />
          )}
          {section.heading === 'Labels' && section.empty ? (
            <Fold open={showEmpty} label={showEmpty ? 'Hide empty labels' : `${section.empty} empty`} onPress={() => setShowEmpty((o) => !o)} />
          ) : null}
        </View>
      ))}
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  // Takes the header's free room, so the title measures what it may use.
  filterTitle: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: TITLE_GAP, minWidth: 0 },
  measure: { position: 'absolute', left: 0, top: 0, width: 4000, flexDirection: 'row', alignItems: 'flex-start', opacity: 0 },
  measureRow: { flexDirection: 'row', alignItems: 'center', gap: TITLE_GAP },
  measureBar: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 16 },
  markBox: { width: 16 },
  clearBox: { width: 17 },
  shrink: { flexShrink: 1 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingBottom: 8,
  },
  barCompact: {
    gap: 4,
    paddingHorizontal: 12,
  },
  spacer: { flex: 1 },
  controlWrap: { flexShrink: 1 },
  control: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    height: 32,
    minWidth: 36,
    justifyContent: 'center',
    paddingHorizontal: 10,
    borderRadius: 9,
    backgroundColor: Theme.bgAlt,
  },
  controlCompact: {
    gap: 3,
    paddingHorizontal: 7,
  },
  controlActive: {
    backgroundColor: Theme.bgHighlight,
  },
  controlValue: {
    fontSize: 13,
    fontWeight: '600',
    color: Theme.text,
  },
  controlValueCompact: {
    fontSize: 12,
  },
  sep: { height: StyleSheet.hairlineWidth, backgroundColor: Theme.border, marginVertical: 6, marginHorizontal: 12 },
  menu: {
    position: 'absolute',
    borderRadius: 14,
    backgroundColor: Theme.bg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.border,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 12,
    overflow: 'hidden',
  },
  menuContent: {
    padding: 6,
  },
  heading: {
    fontSize: 12,
    fontWeight: '600',
    color: Theme.textMuted0,
    paddingHorizontal: 10,
    paddingTop: 12,
    paddingBottom: 4,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 10,
    borderRadius: 9,
  },
  rowSelected: {
    backgroundColor: Theme.bgHighlight,
  },
  mark: {
    width: 18,
    alignItems: 'center',
  },
  rowName: {
    flex: 1,
    fontSize: 15,
    color: Theme.text,
  },
  rowNameSelected: {
    fontWeight: '600',
  },
  rowCount: {
    fontSize: 13,
    color: Theme.textMuted0,
    fontVariant: ['tabular-nums'],
  },
  fold: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 44,
    paddingHorizontal: 10,
  },
  foldText: {
    fontSize: 13,
    color: Theme.textMuted0,
  },
}));
