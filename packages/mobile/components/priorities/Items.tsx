// A priority's items as one flat list on the phone (web
// components/priorities/Items, the same model: lib/priorityList
// PriorityModel): its sessions, plans and critical tasks, best first (needs
// you, working, idle, not started), each one 44pt line in the app's own marks
// (a session's inbox mark, a task's status disc, the plan glyph), the whole
// line opening the native session, task or plan screen. A line says its whole
// title, wrapping when it does not fit, and at the right of its first line
// only an age (a session's last activity, a task's making), a plan its
// progress: the mark carries the state. A session whose change is shipping
// adds the inbox's Shipping under-line beneath its title (inbox/ActivityLine).
// On the list a row draws every open item (the critical path is never cut),
// then one fold line, "4 done, 6 low priority", whose counts open those items
// in place, each open count drawn pressed and its items in the open items'
// column, told apart by their marks and dimmed titles. A priority's screen (`page`) folds
// nothing: every open item, then its low-priority tasks as quiet lines, then
// its completed items drawn as the Completed timeline (timelineParts), with
// its sessions' pushes to main and where they went live (ShipLines). A
// line's ⋯ holds its own actions (web's hover ones: a session's Snooze…,
// Stash and Close, a task's Done, Drop and Low priority, a plan's Done and
// Drop) and, for a session, Not this priority and Move to… for whoever may move it.
// The words are lib/prioritiesList's (itemMeta, itemFold, itemRoute).
import { memo, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { progressEntries, type PriorityProgressEvent, type PriorityRow, type PriorityShip, type ProgressEntry } from '@codecast/shared/contracts/priorities';
import type { ShippingActivity } from '@codecast/shared/contracts/sessionActivity';
import { closedFinished, onCriticalPath, sessionRowStatus, type ItemLine, type PriorityModel } from '@codecast/web/lib/priorityList';
import { pageTimeline, placeShips, type ShipGroup } from '@codecast/web/lib/priorityTimeline';
import { ProgressHistoryEntry } from './ProgressHistoryEntry';
import { ShipHistoryEntry, ShipLines } from './ShipLines';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';
import { ActivityLine } from '@/components/inbox/ActivityLine';
import { appAlert, showActionSheet } from '@/lib/popups';
import { shippingOf } from '@/lib/inboxActivity';
import { foldCounts, itemActions, itemFold, itemLabel, itemMeta, itemRoute, itemTitle, sessionMenu, sessionSnoozeItems, sessionTargets } from '@/lib/prioritiesList';
import { More, itemStore, writes, type OwnOf } from './PriorityParts';
import { GAP, TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine, useTimelineGreen } from './timelineParts';

const NO_PROGRESS: readonly PriorityProgressEvent[] = [];
const NO_SHIPS: readonly PriorityShip[] = [];

export const ItemList = memo(function ItemList({ model, now, own, page = false, quiet = false, progress = NO_PROGRESS, ships = NO_SHIPS, shipsCut = false }: {
  model: PriorityModel;
  /** A screen's progress events, oldest first (its view's progress_history): its History draws each estimate and goal change. */
  progress?: readonly PriorityProgressEvent[];
  /** A screen's pushes to main, newest first (hooks/usePriorityShips): its History draws each with where it went live. */
  ships?: readonly PriorityShip[];
  /** Older pushes were left out: History ends "Earlier changes not shown". */
  shipsCut?: boolean;
  now: number;
  own: OwnOf;
  /** A priority's own screen: nothing folds; low-priority tasks follow the open items quiet, and the completed ones draw as a timeline. */
  page?: boolean;
  /** Every line quiet (a completed priority's leftovers on the Completed timeline): its titles dim, its marks at full strength. */
  quiet?: boolean;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const [doneOpen, setDoneOpen] = useState(false);
  const [lowOpen, setLowOpen] = useState(false);
  const { row } = model;
  const fold = itemFold(model);
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  const line = (item: ItemLine, dim?: boolean, dated?: boolean) => <ItemRow key={`${item.kind}:${item.id}`} row={row} item={item} now={now} own={own} quiet={quiet || dim || (item.kind === 'session' && !onCriticalPath(item))} dated={dated} />;
  const quietLine = (item: ItemLine) => line(item, true);
  // A screen with only progress or pushes to show still draws its History.
  if (fold.empty && !(page && (progress.length || ships.length))) {
    // The list read none of a cut row's items: its screen has them. On that screen they are still loading, so it draws nothing yet.
    if ((fold.empty === 'on_page' && page) || fold.empty === 'quiet') return null;
    return fold.empty === 'on_page'
      ? <Small label="Its items are on its screen" onPress={openPriority} testID={`priorities-items-more-${row.short_id}`} />
      : <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, styles.nothing]} testID={`priorities-items-empty-${row.short_id}`}>Nothing linked yet</RNText>;
  }
  if (page) {
    return (
      <RNView testID={`priorities-items-${row.short_id}`}>
        {fold.open.map((i) => line(i))}
        {fold.low.length > 0 && <RNView testID={`priorities-items-low-list-${row.short_id}`}>{fold.low.map(quietLine)}</RNView>}
        {(fold.done.length > 0 || progress.length > 0 || ships.length > 0) && <DoneTimeline row={row} done={fold.done} progress={progress} ships={ships} shipsCut={shipsCut} now={now} line={(i) => line(i, false, true)} />}
      </RNView>
    );
  }
  const counts = foldCounts(fold);
  const toggles = { done: [doneOpen, setDoneOpen], low: [lowOpen, setLowOpen] } as const;
  // One fold line of counts that open in place: "59 done, 13 low priority"; a cut row adds "More on its screen".
  // Every count carries its chevron, and an open one is drawn pressed. A count's button names itself, so VoiceOver
  // reads its words, never the chevron's icon-font glyph.
  const parts: ReactNode[] = counts.map(({ key, label }) => {
    const [open, setOpen] = toggles[key];
    return (
      <TouchableOpacity
        key={key}
        onPress={() => setOpen((o) => !o)}
        style={[styles.small, styles.count, open && styles.countOn]}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        testID={`priorities-items-${key}-${row.short_id}`}
      >
        <Feather name={open ? 'chevron-down' : 'chevron-right'} size={12} color={open ? Theme.text : Theme.textDim} />
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, open && styles.countOnText]}>{label}</RNText>
      </TouchableOpacity>
    );
  });
  if (fold.cut) parts.push(<Small key="more" label="More on its screen" onPress={openPriority} testID={`priorities-items-more-${row.short_id}`} />);
  return (
    <RNView testID={`priorities-items-${row.short_id}`}>
      {fold.open.map((i) => line(i))}
      {parts.length > 0 && <RNView style={styles.fold} testID={`priorities-items-fold-${row.short_id}`}>{parts}</RNView>}
      {/* An opened fold's items follow the fold line, in its order; their marks and dimmed titles say they are not open. */}
      {doneOpen && fold.done.length > 0 && <RNView style={styles.folded} testID={`priorities-items-done-list-${row.short_id}`}>{fold.done.map((i) => line(i))}</RNView>}
      {lowOpen && fold.low.length > 0 && <RNView style={styles.folded} testID={`priorities-items-low-list-${row.short_id}`}>{fold.low.map(quietLine)}</RNView>}
    </RNView>
  );
});

/** A finished item that ended without its work done (a dropped task, a session closed before it was done or shipped): its node is the ✕, as on web. */
const closedUnfinished = (item: ItemLine) => (item.kind === 'task' ? item.status === 'dropped' : item.kind === 'session' && sessionRowStatus(item).mark === 'killed');

/** A screen's completed items as the Completed timeline draws them (timelineParts): its header, then each local day's items on the spine, newest first. */
function DoneTimeline({ row, done, progress, ships, shipsCut, now, line }: { row: PriorityRow; done: readonly ItemLine[]; progress: readonly PriorityProgressEvent[]; ships: readonly PriorityShip[]; shipsCut: boolean; now: number; line: (item: ItemLine) => ReactNode }) {
  const green = useTimelineGreen();
  const Theme = useTheme();
  const entries = useMemo(() => progressEntries(progress).map((p) => ({ ...p, at: p.event.at })), [progress]);
  // A session that finished on a push's day carries it under its own row; the rest are "Shipped from" entries, as on web.
  const placed = useMemo(() => placeShips(ships, done), [ships, done]);
  const t = useMemo(() => pageTimeline<ItemLine, never, ProgressEntry & { at: number }, ShipGroup<PriorityShip>>(done, [], now, undefined, entries, placed.groups), [done, entries, placed, now]);
  const newest = t.days.flatMap((d) => d.entries).find((e) => e.item)?.item;
  return (
    <RNView style={styles.timeline} testID={`priorities-items-done-list-${row.short_id}`}>
      <TimelineHeader timeline={t} green={green} bars testID={`priorities-items-timeline-${row.short_id}`} />
      {t.days.map((day, i) => (
        <RNView key={day.key} testID={`priorities-items-day-${day.key}`}>
          <TimelineSpine index={i} days={t.days.length} green={green} />
          <TimelineDayLabel label={day.label} />
          {day.entries.map(({ item, progress: p, shipped }) => p ? (
            <ProgressHistoryEntry key={`progress:${p.kind}:${p.at}`} entry={p} />
          ) : shipped ? (
            <ShipHistoryEntry key={`ship:${shipped.key}`} group={shipped} />
          ) : item && (
            <RNView key={`${item.kind}:${item.id}`} style={styles.entry}>
              <RNView style={styles.entryNode}><TimelineNode closed={closedUnfinished(item)} newest={item === newest} green={green} nodeID={`priorities-items-node-${item.short_id}`} /></RNView>
              <RNView style={styles.entryLine}>
                {line(item)}
                {placed.under.has(item.id) ? <ShipLines ships={placed.under.get(item.id)!} /> : null}
              </RNView>
            </RNView>
          ))}
        </RNView>
      ))}
      {shipsCut ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, styles.nothing, { color: Theme.textDim }]} testID={`priorities-ships-cut-${row.short_id}`}>Earlier changes not shown</RNText> : null}
    </RNView>
  );
}

/** A quiet 44pt press at the items' edge: "More on its screen", "N done"'s twin. */
function Small({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.small} accessibilityRole="link" testID={testID}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{label}</RNText>
    </TouchableOpacity>
  );
}

/** One item: its mark, its whole title (wrapping) and under it what it says of itself, the whole line opening it; its ⋯ after it. A quiet line (a low-priority task, a session off the critical path) dims its title, its mark at full strength. */
/** `dated`: under a timeline's day heading, which says when, so no age of its own (a plan keeps its progress), as on web. */
const ItemRow = memo(function ItemRow({ row, item, now, own, quiet, dated }: { row: PriorityRow; item: ItemLine; now: number; own: OwnOf; quiet?: boolean; dated?: boolean }) {
  const Theme = useTheme();
  const router = useRouter();
  const shipping = useShipping(item, now);
  const title = itemTitle(item);
  const meta = dated && item.kind !== 'plan' ? null : itemMeta(item, now);
  const dim = item.state === 'done' || quiet;
  const dropped = item.kind === 'task' && item.status === 'dropped';
  const route = itemRoute(item);
  // Its own actions first (web's hover cluster: lib/prioritiesList itemActions), then a session's place on the priority.
  const acts = itemActions(row, item, itemStore, {
    snooze: () => showActionSheet('Snooze until', sessionSnoozeItems(item.id, itemStore, Date.now())),
  });
  const place = item.kind === 'session'
    ? sessionMenu(row, item, writes, {
      moveTo: () => {
        const targets = sessionTargets(row, own(row));
        if (targets.length === 0) return appAlert('No other priority', 'You have no other active priority to move it to.');
        showActionSheet('Move to', targets.map((p) => ({
          label: `${p.rank != null ? `#${p.rank} ` : ''}${p.title}`,
          onPress: () => writes.moveSession(item.short_id, row.short_id, p.short_id),
        })));
      },
    })
    : null;
  const actions = acts.length || place ? [...acts, ...(place ?? [])] : null;
  return (
    <RNView style={styles.row} testID={`priorities-item-${item.short_id}`}>
      <TouchableOpacity
        style={styles.press}
        onPress={route ? () => router.push(route as never) : undefined}
        disabled={!route}
        activeOpacity={0.6}
        accessibilityRole="link"
        accessibilityLabel={itemLabel(item, title, now)}
        testID={`priorities-item-open-${item.short_id}`}
      >
        <RNView style={styles.head}>
          {/* A timeline row's mark is its spine node (done or closed), as on the Completed timeline: one mark a row. */}
          {!dated && <RNView style={styles.mark}><ItemMark item={item} /></RNView>}
          {/* The title is whole, wrapping when it does not fit; its age sits at the right of its first line. */}
          <RNView style={styles.text}>
            <RNView style={styles.firstLine}>
              <RNText style={[styles.title, dim && { color: Theme.textDim }, dropped && styles.struck]} testID={`priorities-item-title-${item.short_id}`}>{title}</RNText>
              {meta ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, styles.age]} numberOfLines={1} testID={`priorities-item-meta-${item.short_id}`}>{meta}</RNText> : null}
            </RNView>
          </RNView>
        </RNView>
        {/* A shipping change's line under the title: the inbox's own under-line, its ↳ centred under the mark. */}
        {shipping ? (
          <RNView style={styles.shippingLine} testID={`priorities-item-shipping-${item.short_id}`}>
            <ActivityLine activity={shipping} now={now} />
          </RNView>
        ) : null}
      </TouchableOpacity>
      {/* A line without a ⋯ keeps its width empty, so every line's age ends at one edge. */}
      {actions ? <More label={`More for ${title}`} onPress={() => showActionSheet(title, actions)} testID={`priorities-item-menu-${item.short_id}`} /> : <RNView style={styles.menuSpace} testID={`priorities-item-menu-space-${item.short_id}`} />}
    </RNView>
  );
});

/** A session's change while it ships, as the inbox's Shipping section reads it (lib/inboxActivity shippingOf); null for every other line, which reads nothing. */
function useShipping(item: ItemLine, now: number): ShippingActivity | null {
  // `now` is the list's coarse clock, never Date.now(): a selector read twice in one render gives the same string, and the parse keeps its ref until it changes.
  const sig = useInboxStore((st) => {
    const a = shippingOf(st as any, item, now);
    return a ? JSON.stringify(a) : null;
  });
  return useMemo(() => (sig ? (JSON.parse(sig) as ShippingActivity) : null), [sig]);
}

/** An item's mark: a session's inbox mark, a task's status disc, the plan glyph. */
export function ItemMark({ item }: { item: ItemLine }) {
  const Theme = useTheme();
  if (item.kind === 'session') return closedFinished(item)
    ? <SessionStatusMark status="done" color="var(--sol-class-green)" size={12} />
    : <SessionStatusMark status={sessionRowStatus(item).mark} size={12} />;
  if (item.kind === 'plan') return <Feather name="map" size={13} color={item.state === 'done' ? Theme.textDim : Theme.violet} />;
  return <TaskStatusMark status={item.status} size={13} />;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  // 13pt above and below an 18pt first line make a one-line row 44pt, its mark, age and ⋯ centred on that line; a wrapped title grows the row downward.
  press: { flex: 1, minWidth: 0, minHeight: 44, paddingVertical: 13 },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  mark: { width: 16, height: 18, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, gap: 2 },
  firstLine: { flexDirection: 'row', alignItems: 'baseline' },
  title: { flex: 1, minWidth: 0, fontSize: 13.5, color: Theme.text, lineHeight: 18 },
  struck: { textDecorationLine: 'line-through' },
  meta: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  small: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 44 },
  fold: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 8 },
  /** A fold count: an open one is drawn pressed, so which fold is open reads at a glance. */
  count: { paddingHorizontal: 4, marginLeft: -4, borderRadius: 4 },
  countOn: { backgroundColor: Theme.bgAlt },
  countOnText: { color: Theme.text, fontWeight: '600' },
  /** An opened fold's items: in the open items' column, so every mark lines up. */
  folded: { marginBottom: 4 },
  /** The under-line's ↳ centres on a 6pt mark 3pt in (inbox/ActivityLine); 5pt more puts it under this row's 16pt one. */
  shippingLine: { paddingLeft: 5, minWidth: 0 },
  age: { marginLeft: 8, flexShrink: 0 },
  /** The ⋯'s 44pt (PriorityParts More), held empty on a line without one. */
  menuSpace: { width: 44 },
  timeline: { marginTop: 20 },
  entry: { flexDirection: 'row', alignItems: 'flex-start', gap: GAP },
  /** The node centred on its line's first line (the row's 44pt band). */
  entryNode: { height: 44, justifyContent: 'center' },
  entryLine: { flex: 1, minWidth: 0 },
  nothing: { paddingVertical: 10 },
}));
