// The Completed timeline at the foot of the phone's Priorities list, web's
// CompletedTimeline from the same pure function (web lib/priorityTimeline
// completedTimeline): a header (no day bars: the list's rows draw no day
// strip), then a faint green spine down the rank column
// with a check node per completed priority (an ✕ for one the person closed
// unfinished), newest first under its local week ("W50: Dec 6 – 12"); one the
// person hid is left out. Each entry is one line: its title (to its screen)
// and, when it left something open, a chevron; then where its items' ages end
// its workspace's mark (when several are shown) and how many days it took,
// then ⋯ (the owner's Restore and Hide from timeline) in its items' ⋯ column.
// The last week's entries start open unless closed unfinished, the rest folded (View options' Expand recently completed and Expand completed,
// web lib/priorityTimeline startsOpen); its chevron opens whatever it left open (web
// lib/priorityList leftoverModel: open items off the critical path), in the
// list's own item lines (components/priorities/Items), quiet; compact draws the head alone.
// Titles are muted and regular weight, as everything here is quiet
// (timelineParts): it must not pull the eye from the open priorities.
// Nothing here animates.
import { memo, useState } from 'react';
import Feather from '@expo/vector-icons/Feather';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { finishedSessions, leftoverModel, type PriorityModel } from '@codecast/web/lib/priorityList';
import { durationLabel, startsOpen, type CompletedTimeline as Timeline } from '@codecast/web/lib/priorityTimeline';
import { workspaceLabel } from '@codecast/web/lib/prioritySections';
import { showActionSheet } from '@/lib/popups';
import { More, priorityMenuSheet, type OwnOf } from './PriorityParts';
import { ItemList } from './Items';
import { OwnerFace, WorkspaceMark } from './PrioritiesToolbar';
import { GAP, RANK, TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine, useTimelineGreen } from './timelineParts';

export function CompletedTimeline({ timeline, models, now, own, compact, expanded, faces, workspaces, workspaceNames }: {
  timeline: Timeline;
  models: ReadonlyMap<string, PriorityModel>;
  now: number;
  own: OwnOf;
  /** One line per priority: the head alone. */
  compact: boolean;
  /** View options' Expand completed and Expand recently completed: which entries start open. */
  expanded: { completedOpen: boolean; recentOpen: boolean };
  /** A teammate's priority is on the page: each entry shows its owner's face. */
  faces: boolean;
  /** More than one workspace is shown: each entry names its workspace. */
  workspaces: boolean;
  workspaceNames: Readonly<Record<string, string>>;
}) {
  const green = useTimelineGreen();
  if (timeline.count === 0) return null;
  const newest = timeline.weeks[0].entries[0].row.short_id;
  return (
    <RNView style={styles.section} testID="priorities-completed">
      <TimelineHeader timeline={timeline} green={green} />
      {timeline.weeks.map((week, i) => (
        <RNView key={week.key} testID={`priorities-completed-week-${week.key}`}>
          <TimelineSpine index={i} days={timeline.weeks.length} green={green} />
          <TimelineDayLabel label={week.label} />
          {week.entries.map((e) => {
            const m = models.get(e.row.short_id);
            const open = startsOpen(e, now, expanded);
            return m ? (
              <Entry
                // Changing either option starts every entry over from it, its chevron flips included.
                key={`${e.row.short_id}:${open}`}
                expanded={open}
                model={m}
                days={e.days}
                newest={e.row.short_id === newest}
                face={faces}
                workspace={workspaces ? workspaceLabel(e.row.workspace, workspaceNames) : undefined}
                compact={compact}
                now={now}
                own={own}
                green={green}
              />
            ) : null;
          })}
        </RNView>
      ))}
    </RNView>
  );
}

/** One completed priority. Memoized: typing in the search field re-renders the list with every entry's props unchanged. */
const Entry = memo(function Entry({ model, days, newest, face, workspace, compact, expanded, now, own, green }: {
  model: PriorityModel;
  days: number;
  newest: boolean;
  face: boolean;
  workspace?: string;
  compact: boolean;
  expanded: boolean;
  now: number;
  own: OwnOf;
  green: string;
}) {
  const router = useRouter();
  const Theme = useTheme();
  const [open, setOpen] = useState(expanded);
  const { row } = model;
  const closed = row.status === 'done' && !!row.abandoned;
  const leftovers = leftoverModel(model);
  const hasLeftovers = !compact && (leftovers.open.length > 0 || leftovers.low.length > 0);
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  const menu = () => {
    const { title, items } = priorityMenuSheet(row, own, openPriority, finishedSessions(leftovers));
    showActionSheet(title, items);
  };

  return (
    <RNView style={styles.entry} testID={`priorities-completed-${row.short_id}`}>
      <RNView style={styles.head}>
        <TimelineNode closed={closed} newest={newest} green={green} nodeID={`priorities-completed-node-${row.short_id}`} />
        {face && <OwnerFace row={row} />}
        <RNView style={styles.headTitle}>
          <TouchableOpacity style={styles.titlePress} onPress={openPriority} accessibilityRole="link" testID={`priorities-completed-open-${row.short_id}`}>
            <RNText style={styles.title}>{row.title}</RNText>
          </TouchableOpacity>
          {/* After the title, as a Sleeping or Stashed fold's chevron follows its label: the days keep their edge. */}
          {hasLeftovers && (
            <TouchableOpacity
              onPress={() => setOpen((o) => !o)}
              style={styles.toggle}
              hitSlop={TOGGLE_SLOP}
              accessibilityRole="button"
              accessibilityLabel={open ? 'Collapse' : 'Expand'}
              accessibilityState={{ expanded: open }}
              testID={`priorities-completed-toggle-${row.short_id}`}
            >
              <Feather name={open ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />
            </TouchableOpacity>
          )}
        </RNView>
        {/* Where the items' ages end: the workspace's mark (several shown), then the days; its ⋯ in the items' ⋯ column. */}
        <RNView style={styles.end}>
          {workspace && (
            <RNView style={styles.workspace} accessible accessibilityLabel={workspace} testID={`priorities-completed-workspace-${row.short_id}`}>
              <WorkspaceMark workspace={row.workspace} size={12} />
            </RNView>
          )}
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.days} testID={`priorities-completed-days-${row.short_id}`}>{durationLabel(days)}</RNText>
          <More label={`More for ${row.title}`} onPress={menu} testID={`priorities-completed-menu-${row.short_id}`} />
        </RNView>
      </RNView>
      {hasLeftovers && open && (
        <RNView style={styles.body} testID={`priorities-completed-leftovers-${row.short_id}`}>
          <ItemList model={leftovers} now={now} own={own} page quiet />
        </RNView>
      )}
    </RNView>
  );
});

const TOGGLE_SLOP = { left: 10, right: 10 };

const styles = themedStyles((Theme) => StyleSheet.create({
  section: { marginTop: 20 },
  entry: { paddingBottom: 6 },
  head: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44 },
  headTitle: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
  titlePress: { flexShrink: 1, minHeight: 44, justifyContent: 'center', paddingVertical: 4 },
  title: { fontSize: 15, fontWeight: '400', color: Theme.textMuted, lineHeight: 20 },
  // No gap before ⋯: the days end where an item's age does, against its ⋯ column (Items row).
  end: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  workspace: { marginRight: 4 },
  days: { fontSize: 12.5, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  // 24 wide and 44 tall, with 10 of slop each side: a 44pt target.
  toggle: { width: 24, height: 44, alignItems: 'center', justifyContent: 'center' },
  body: { marginLeft: RANK + GAP },
}));
