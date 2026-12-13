// The Completed timeline at the foot of the phone's Priorities list, web's
// CompletedTimeline from the same pure function (web lib/priorityTimeline
// completedTimeline): a header with this week's and this month's counts and a
// bar per day for the last seven, then a green spine down the rank column
// with a check node per completed priority (an ✕ and Closed for one the
// person closed unfinished), newest first under its local week ("W50: Dec 6 – 12"); one the
// person hid is left out. Each entry is one line: its title (to its screen),
// then where its items' ages end its workspace's mark (when several are
// shown) and how many days it took, then ⋯ (the owner's Restore and Hide from
// timeline) in its items' ⋯ column. Under it, whatever it left open (web lib/priorityList leftoverModel:
// open items off the critical path), in the list's own item lines
// (components/priorities/Items); compact draws the head alone.
// Nothing here animates.
import { memo } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles } from '@/constants/Theme';
import { finishedSessions, leftoverModel, type PriorityModel } from '@codecast/web/lib/priorityList';
import { durationLabel, type CompletedTimeline as Timeline } from '@codecast/web/lib/priorityTimeline';
import { workspaceLabel } from '@codecast/web/lib/prioritySections';
import { showActionSheet } from '@/lib/popups';
import { More, priorityMenuSheet, type OwnOf } from './PriorityParts';
import { ItemList } from './Items';
import { OwnerFace, WorkspaceMark } from './PrioritiesToolbar';
import { GAP, RANK, TimelineDayLabel, TimelineHeader, TimelineNode, TimelineSpine, useTimelineGreen } from './timelineParts';

export function CompletedTimeline({ timeline, models, now, own, compact, faces, workspaces, workspaceNames }: {
  timeline: Timeline;
  models: ReadonlyMap<string, PriorityModel>;
  now: number;
  own: OwnOf;
  /** One line per priority: the head alone. */
  compact: boolean;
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
            return m ? (
              <Entry
                key={e.row.short_id}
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
const Entry = memo(function Entry({ model, days, newest, face, workspace, compact, now, own, green }: {
  model: PriorityModel;
  days: number;
  newest: boolean;
  face: boolean;
  workspace?: string;
  compact: boolean;
  now: number;
  own: OwnOf;
  green: string;
}) {
  const router = useRouter();
  const { row } = model;
  const closed = row.status === 'done' && !!row.abandoned;
  const leftovers = leftoverModel(model);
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
          {closed && (
            <RNView style={styles.pill} testID={`priorities-completed-closed-${row.short_id}`}>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.pillText}>Closed</RNText>
            </RNView>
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
      {!compact && (leftovers.open.length > 0 || leftovers.low.length > 0) && (
        <RNView style={styles.body} testID={`priorities-completed-leftovers-${row.short_id}`}>
          <ItemList model={leftovers} now={now} own={own} page />
        </RNView>
      )}
    </RNView>
  );
});

const styles = themedStyles((Theme) => StyleSheet.create({
  section: { marginTop: 20 },
  entry: { paddingBottom: 6 },
  head: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44 },
  headTitle: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
  titlePress: { flexShrink: 1, minHeight: 44, justifyContent: 'center', paddingVertical: 4 },
  title: { fontSize: 15, fontWeight: '700', color: Theme.text, lineHeight: 20 },
  pill: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 6, borderColor: Theme.border },
  pillText: { fontSize: 11, fontWeight: '500', lineHeight: 16, color: Theme.textDim },
  // No gap before ⋯: the days end where an item's age does, against its ⋯ column (Items row).
  end: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  workspace: { marginRight: 4 },
  days: { fontSize: 12.5, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  body: { marginLeft: RANK + GAP },
}));
