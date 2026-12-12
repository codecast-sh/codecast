// A priority's items as one flat list on the phone (web
// components/priorities/Items, the same model: lib/priorityList
// PriorityModel): its sessions, plans and critical tasks, best first (needs
// you, working, idle, not started), each one 44pt line in the app's own marks
// (a session's inbox mark, a task's status disc, the plan glyph), the whole
// line opening the native session, task or plan screen. A line says its title
// on one line and under it only an age (a session's last activity, a task's
// making), a plan its progress: the mark carries the state. A session whose
// change is shipping says where the change is instead, as the inbox's
// Shipping section does (inbox/ActivityLine ShippingStatus). On the list a
// row draws its first few open items (`limit`, LIST_ITEMS: every session that
// needs you, however many, then the rest to the limit; web shownItems), then
// one fold line, "15 more, 4 done, 6 low priority": "N more" opens its
// screen, the counts open those items in place. A priority's screen (`page`) folds
// nothing: every open item, then its low-priority tasks as quiet lines, then
// its completed items drawn as the Completed timeline (timelineParts). A
// session's ⋯ holds Not this priority and Move to… for whoever may move it.
// The words are lib/prioritiesList's (itemMeta, itemFold, itemRoute).
import { memo, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import type { ShippingActivity } from '@codecast/shared/contracts/sessionActivity';
import { sessionRowStatus, type ItemLine, type PriorityModel } from '@codecast/web/lib/priorityList';
import { itemsTimeline } from '@codecast/web/lib/priorityTimeline';
import { lookup } from '@codecast/web/lib/liveEntities';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { SessionStatusMark, TaskStatusMark } from '@/components/marks';
import { ShippingStatus } from '@/components/inbox/ActivityLine';
import { appAlert, showActionSheet } from '@/lib/popups';
import { shippingOf } from '@/lib/inboxActivity';
import { foldCounts, itemFold, itemLabel, itemMeta, itemRoute, itemTitle, sessionMenu, sessionTargets, workflowRef } from '@/lib/prioritiesList';
import { More, writes, type OwnOf } from './PriorityParts';
import { GAP, TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine, useTimelineGreen } from './timelineParts';

export const ItemList = memo(function ItemList({ model, now, own, limit, foldDone = true, page = false }: {
  model: PriorityModel;
  now: number;
  own: OwnOf;
  /** Draw at most this many open items, then "N more" to the priority's screen (the list); none: all of them. */
  limit?: number;
  /** Done and low-priority items fold under one line (the list); off, the done ones follow the open ones (a timeline entry, finished whole). */
  foldDone?: boolean;
  /** A priority's own screen: nothing folds; low-priority tasks follow the open items quiet, and the completed ones draw as a timeline. */
  page?: boolean;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const [doneOpen, setDoneOpen] = useState(false);
  const [lowOpen, setLowOpen] = useState(false);
  const { row } = model;
  const fold = itemFold(model, page ? undefined : limit);
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  const line = (item: ItemLine, quiet?: boolean, dated?: boolean) => <ItemRow key={`${item.kind}:${item.id}`} row={row} item={item} now={now} own={own} quiet={quiet} dated={dated} />;
  const quietLine = (item: ItemLine) => line(item, true);
  if (fold.empty) {
    // The list read none of a cut row's items: its screen has them. On that screen they are still loading, so it draws nothing yet.
    if (fold.empty === 'on_page' && page) return null;
    return fold.empty === 'on_page'
      ? <Small label="Its items are on its screen" onPress={openPriority} testID={`priorities-items-more-${row.short_id}`} />
      : <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, styles.nothing]} testID={`priorities-items-empty-${row.short_id}`}>Nothing linked yet</RNText>;
  }
  if (page) {
    return (
      <RNView testID={`priorities-items-${row.short_id}`}>
        {fold.shown.map((i) => line(i))}
        {fold.low.length > 0 && <RNView testID={`priorities-items-low-list-${row.short_id}`}>{fold.low.map(quietLine)}</RNView>}
        {fold.done.length > 0 && <DoneTimeline row={row} done={fold.done} now={now} line={(i) => line(i, false, true)} />}
      </RNView>
    );
  }
  const counts = foldDone ? foldCounts(fold) : [];
  const toggles = { done: [doneOpen, setDoneOpen], low: [lowOpen, setLowOpen] } as const;
  // One fold line: "15 more" to the screen, then the counts that open in place: "15 more, 59 done, 13 low priority".
  // The chevron marks the counts as opening in place, so it leads the line only when a count does: after
  // "N more" it would read as a separator. A count's button names itself, so VoiceOver reads its words, never the
  // chevron's icon-font glyph.
  const parts: Array<[string, ReactNode]> = [];
  if (fold.more > 0 || (fold.cut && limit != null)) {
    parts.push(['more', <Small key="more" label={fold.more > 0 ? `${fold.more} more` : 'More on its screen'} onPress={openPriority} testID={`priorities-items-more-${row.short_id}`} />]);
  }
  counts.forEach(({ key, label }, i) => {
    const [open, setOpen] = toggles[key];
    parts.push([key, (
      <TouchableOpacity
        key={key}
        onPress={() => setOpen((o) => !o)}
        style={styles.small}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        testID={`priorities-items-${key}-${row.short_id}`}
      >
        {i === 0 && parts.length === 0 && <Feather name={open ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />}
        <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{label}</RNText>
      </TouchableOpacity>
    )]);
  });
  return (
    <RNView testID={`priorities-items-${row.short_id}`}>
      {fold.shown.map((i) => line(i))}
      {!foldDone && fold.done.map((i) => line(i))}
      {parts.length > 0 && (
        <RNView style={styles.fold} testID={`priorities-items-fold-${row.short_id}`}>
          {parts.map(([key, part], i) => (
            <RNView key={key} style={styles.foldPart}>
              {i > 0 && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta} accessibilityElementsHidden importantForAccessibility="no">, </RNText>}
              {part}
            </RNView>
          ))}
        </RNView>
      )}
      {foldDone && lowOpen && fold.low.length > 0 && <RNView testID={`priorities-items-low-list-${row.short_id}`}>{fold.low.map(quietLine)}</RNView>}
      {foldDone && doneOpen && fold.done.length > 0 && <RNView testID={`priorities-items-done-list-${row.short_id}`}>{fold.done.map((i) => line(i))}</RNView>}
    </RNView>
  );
});

/** A finished item that ended without its work done (a dropped task, a session closed before it shipped): its node is the ✕, as on web. */
const closedUnfinished = (item: ItemLine) => (item.kind === 'task' ? item.status === 'dropped' : item.kind === 'session' && sessionRowStatus(item).mark === 'killed');

/** A screen's completed items as the Completed timeline draws them (timelineParts): its header, then each local day's items on the spine, newest first. */
function DoneTimeline({ row, done, now, line }: { row: PriorityRow; done: readonly ItemLine[]; now: number; line: (item: ItemLine) => ReactNode }) {
  const green = useTimelineGreen();
  const t = useMemo(() => itemsTimeline(done, now), [done, now]);
  const newest = t.days[0]?.entries[0]?.item;
  return (
    <RNView style={styles.timeline} testID={`priorities-items-done-list-${row.short_id}`}>
      <TimelineHeader timeline={t} green={green} testID={`priorities-items-timeline-${row.short_id}`} />
      {t.days.map((day, i) => (
        <RNView key={day.key} testID={`priorities-items-day-${day.key}`}>
          <TimelineSpine index={i} days={t.days.length} green={green} />
          <TimelineDayLabel label={day.label} />
          {day.entries.map(({ item }) => (
            <RNView key={`${item.kind}:${item.id}`} style={styles.entry}>
              <RNView style={styles.entryNode}><TimelineNode closed={closedUnfinished(item)} newest={item === newest} green={green} nodeID={`priorities-items-node-${item.short_id}`} /></RNView>
              <RNView style={styles.entryLine}>{line(item)}</RNView>
            </RNView>
          ))}
        </RNView>
      ))}
    </RNView>
  );
}

/** A quiet 44pt press at the items' edge: "N more", "N done"'s twin. */
function Small({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  return (
    <TouchableOpacity onPress={onPress} style={styles.small} accessibilityRole="link" testID={testID}>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.meta}>{label}</RNText>
    </TouchableOpacity>
  );
}

/** One item: its mark, its title on one line and under it what it says of itself, the whole line opening it; a session's ⋯ after it. A quiet line (low priority) dims its title, its mark at full strength. */
/** `dated`: under a timeline's day heading, which says when, so no age of its own (a plan keeps its progress), as on web. */
const ItemRow = memo(function ItemRow({ row, item, now, own, quiet, dated }: { row: PriorityRow; item: ItemLine; now: number; own: OwnOf; quiet?: boolean; dated?: boolean }) {
  const Theme = useTheme();
  const router = useRouter();
  // A workflow step's title names its task or plan by id: read the store's title for it.
  const ref = item.kind === 'session' ? workflowRef(item.title) : null;
  const refTitle = useInboxStore((st) => (ref ? (lookup(ref.startsWith('pl-') ? (st as any).plans : st.tasks, ref)?.title as string | undefined) ?? '' : ''));
  const shipping = useShipping(item, now);
  const title = itemTitle(item, () => refTitle || undefined);
  const meta = dated && item.kind !== 'plan' ? null : itemMeta(item, now);
  const dim = item.state === 'done' || quiet;
  const dropped = item.kind === 'task' && item.status === 'dropped';
  const route = itemRoute(item);
  const actions = item.kind === 'session'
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
        {/* A timeline row's mark is its spine node (done or closed), as on the Completed timeline: one mark a row. */}
        {!dated && <RNView style={styles.mark}><ItemMark item={item} /></RNView>}
        {/* The title is whole, wrapping when it does not fit; its age sits at the right of its first line, and a shipping change's line under it. */}
        <RNView style={styles.text}>
          <RNView style={styles.firstLine}>
            <RNText style={[styles.title, dim && { color: Theme.textDim }, dropped && styles.struck]} testID={`priorities-item-title-${item.short_id}`}>{title}</RNText>
            {meta ? <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.meta, styles.age]} numberOfLines={1} testID={`priorities-item-meta-${item.short_id}`}>{meta}</RNText> : null}
          </RNView>
          {shipping ? (
            <RNView style={styles.shippingLine} testID={`priorities-item-shipping-${item.short_id}`}>
              <ShippingStatus activity={shipping} />
            </RNView>
          ) : null}
        </RNView>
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
  if (item.kind === 'session') return <SessionStatusMark status={sessionRowStatus(item).mark} size={12} />;
  if (item.kind === 'plan') return <Feather name="map" size={13} color={item.state === 'done' ? Theme.textDim : Theme.violet} />;
  return <TaskStatusMark status={item.status} size={13} />;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  // 13pt above and below an 18pt first line make a one-line row 44pt, its mark, age and ⋯ centred on that line; a wrapped title grows the row downward.
  press: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'flex-start', gap: 8, minHeight: 44, paddingVertical: 13 },
  mark: { width: 16, height: 18, alignItems: 'center', justifyContent: 'center' },
  text: { flex: 1, minWidth: 0, gap: 2 },
  firstLine: { flexDirection: 'row', alignItems: 'baseline' },
  title: { flex: 1, minWidth: 0, fontSize: 13.5, color: Theme.text, lineHeight: 18 },
  struck: { textDecorationLine: 'line-through' },
  meta: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  small: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', minHeight: 44 },
  fold: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  foldPart: { flexDirection: 'row', alignItems: 'center' },
  shippingLine: { flexDirection: 'row', alignItems: 'center', minWidth: 0 },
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
