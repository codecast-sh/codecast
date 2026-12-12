// The Completed timeline at the foot of the phone's Priorities list, web's
// CompletedTimeline from the same pure function (web lib/priorityTimeline
// completedTimeline): a header with this week's and this month's counts and a
// bar per day for the last seven, then a green spine down the rank column
// with a check node per completed priority (an ✕ and Closed for one the
// person closed unfinished), newest first under its local day; one the
// person hid is left out. Each entry is its title (to its screen) and ⋯
// (the owner's Restore and Hide from timeline), a meta line whose
// "N critical milestones" opens its critical list, and its polish milestones
// open beneath a POLISH x/y head that folds. Milestone lines are the list's
// own (PriorityParts MilestoneLine), so a completed priority stays fully
// actionable: unchecking a critical milestone moves it back up into its
// ranked list on the same paint. Nothing here animates.
import { memo, useState } from 'react';
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useRouter } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import type { LinkLookups } from '@codecast/web/hooks/usePriorityModels';
import type { PriorityModel } from '@codecast/web/lib/priorityList';
import { criticalLabel, durationLabel, type CompletedTimeline as Timeline } from '@codecast/web/lib/priorityTimeline';
import { workspaceLabel } from '@codecast/web/lib/prioritySections';
import { completedBar, timelineMilestones } from '@/lib/prioritiesList';
import { mixColor, solColor } from '@/lib/solColor';
import { showActionSheet } from '@/lib/popups';
import { MilestoneLine, More, priorityMenuSheet, type OwnOf } from './PriorityParts';
import { OwnerFace, WorkspaceMark } from './PrioritiesToolbar';

export function CompletedTimeline({ timeline, models, now, lookups, own, compact, faces, workspaces, workspaceNames }: {
  timeline: Timeline;
  models: ReadonlyMap<string, PriorityModel>;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  /** One line per priority: the head and its meta, no milestones. */
  compact: boolean;
  /** A teammate's priority is on the page: each entry shows its owner's face. */
  faces: boolean;
  /** More than one workspace is shown: each entry names its workspace. */
  workspaces: boolean;
  workspaceNames: Readonly<Record<string, string>>;
}) {
  const Theme = useTheme();
  if (timeline.count === 0) return null;
  const green = solColor('var(--sol-green)', Theme);
  const newest = timeline.days[0].entries[0].row.short_id;
  const last = Math.max(1, timeline.days.length - 1);
  return (
    <RNView style={styles.section} testID="priorities-completed">
      <Header timeline={timeline} green={green} />
      {timeline.days.map((day, i) => (
        <RNView key={day.key} testID={`priorities-completed-day-${day.key}`}>
          {/* The spine, a segment per day, fading toward older ones. */}
          <RNView pointerEvents="none" style={[styles.spine, i === 0 && styles.spineFirst, { backgroundColor: mixColor(green, Math.round(100 - 75 * (i / last)), 'transparent') }]} />
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dayLabel}>{day.label.toUpperCase()}</RNText>
          {day.entries.map((e) => {
            const m = models.get(e.row.short_id);
            return m ? (
              <Entry
                key={e.row.short_id}
                model={m}
                critical={e.critical}
                days={e.days}
                newest={e.row.short_id === newest}
                face={faces}
                workspace={workspaces ? workspaceLabel(e.row.workspace, workspaceNames) : undefined}
                compact={compact}
                now={now}
                lookups={lookups}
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

/** "Completed", this week's and this month's counts, and a bar per day for the last seven (today last). */
function Header({ timeline, green }: { timeline: Timeline; green: string }) {
  const Theme = useTheme();
  const peak = Math.max(1, ...timeline.last7);
  return (
    <RNView style={styles.header} accessibilityRole="header">
      <RNView style={styles.rankColumn}><Feather name="check" size={14} color={green} /></RNView>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.headerTitle}>Completed</RNText>
      <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8} style={styles.headerCounts} testID="priorities-completed-counts">
        {timeline.thisWeek} this week · {timeline.thisMonth} in {timeline.month}
      </RNText>
      <RNView style={styles.bars} accessible accessibilityLabel={`Completed per day, the last seven days: ${timeline.last7.join(', ')}`} testID="priorities-completed-bars">
        {timeline.last7.map((n, i) => {
          const bar = completedBar(n, peak);
          return <RNView key={i} style={[styles.bar, { height: bar.height, backgroundColor: bar.green == null ? mixColor(Theme.border, 70, 'transparent') : mixColor(green, bar.green, 'transparent') }]} />;
        })}
      </RNView>
    </RNView>
  );
}

/** One completed priority. Memoized: typing in the search field re-renders the list with every entry's props unchanged. */
const Entry = memo(function Entry({ model, critical, days, newest, face, workspace, compact, now, lookups, own, green }: {
  model: PriorityModel;
  critical: number;
  days: number;
  newest: boolean;
  face: boolean;
  workspace?: string;
  compact: boolean;
  now: number;
  lookups: LinkLookups;
  own: OwnOf;
  green: string;
}) {
  const Theme = useTheme();
  const router = useRouter();
  const { row } = model;
  const [criticalOpen, setCriticalOpen] = useState(false);
  const [polishOpen, setPolishOpen] = useState(true);
  const lines = timelineMilestones(model);
  const closed = row.status === 'done' && !!row.abandoned;
  const dim = Theme.textDim;
  const openPriority = () => router.push(`/priority/${row.short_id}` as never);
  const menu = () => {
    const { title, items } = priorityMenuSheet(row, own, openPriority);
    showActionSheet(title, items);
  };
  const line = (m: (typeof lines.polish)[number]) => <MilestoneLine key={m.key} model={model} m={m} now={now} lookups={lookups} own={own} defaultOpen={false} strike />;
  const chevron = (open: boolean) => <Feather name={open ? 'chevron-down' : 'chevron-right'} size={12} color={Theme.textDim} />;

  return (
    <RNView style={styles.entry} testID={`priorities-completed-${row.short_id}`}>
      <RNView style={styles.head}>
        <RNView style={styles.rankColumn}>
          <RNView style={newest && !closed ? [styles.halo, { backgroundColor: mixColor(green, 18, 'transparent') }] : undefined} testID={newest ? 'priorities-completed-newest' : undefined}>
            <RNView style={[styles.node, { backgroundColor: closed ? dim : green }]} testID={`priorities-completed-node-${row.short_id}`}>
              <Feather name={closed ? 'x' : 'check'} size={11} color={Theme.bg} />
            </RNView>
          </RNView>
        </RNView>
        {face && <OwnerFace row={row} />}
        <RNView style={styles.headTitle}>
          <TouchableOpacity style={styles.titlePress} onPress={openPriority} accessibilityRole="link" testID={`priorities-completed-open-${row.short_id}`}>
            <RNText style={styles.title} numberOfLines={2}>{row.title}</RNText>
          </TouchableOpacity>
          {row.status === 'done' && (
            <RNView style={[styles.pill, { borderColor: closed ? Theme.border : mixColor(green, 40, 'transparent') }]} testID={`priorities-completed-${closed ? 'closed' : 'done'}-${row.short_id}`}>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.pillText, { color: closed ? dim : green }]}>{closed ? 'Closed' : 'Done'}</RNText>
            </RNView>
          )}
          <More label={`More for ${row.title}`} onPress={menu} testID={`priorities-completed-menu-${row.short_id}`} />
        </RNView>
      </RNView>
      <RNView style={styles.body}>
        <RNView style={styles.meta}>
          {critical > 0 && (
            <>
              <TouchableOpacity
                onPress={() => setCriticalOpen((o) => !o)}
                style={styles.metaPress}
                accessibilityRole="button"
                accessibilityState={{ expanded: criticalOpen }}
                testID={`priorities-completed-critical-${row.short_id}`}
              >
                <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.metaText}>{criticalLabel(critical)}</RNText>
                {chevron(criticalOpen)}
              </TouchableOpacity>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.metaText}>·</RNText>
            </>
          )}
          <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.metaText}>{durationLabel(days)}</RNText>
          {workspace && (
            <>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.metaText}>·</RNText>
              <WorkspaceMark workspace={row.workspace} size={12} />
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={[styles.metaText, styles.workspace]}>{workspace}</RNText>
            </>
          )}
        </RNView>
        {!compact && criticalOpen && lines.critical.length > 0 && <RNView testID={`priorities-completed-critical-list-${row.short_id}`}>{lines.critical.map(line)}</RNView>}
        {!compact && lines.polish.length > 0 && (
          <RNView style={styles.polish}>
            <TouchableOpacity
              onPress={() => setPolishOpen((o) => !o)}
              style={styles.polishHead}
              accessibilityRole="button"
              accessibilityState={{ expanded: polishOpen }}
              testID={`priorities-completed-polish-${row.short_id}`}
            >
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.label}>POLISH</RNText>
              <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={[styles.label, styles.labelCount]}>{lines.polishCount}</RNText>
              {chevron(polishOpen)}
            </TouchableOpacity>
            {polishOpen && lines.polish.map(line)}
          </RNView>
        )}
      </RNView>
    </RNView>
  );
});

// The rank column is the list's (app/priorities.tsx: 18 wide, then 8): the spine and nodes centre in it, titles start after it.
const RANK = 18;
const GAP = 8;

const styles = themedStyles((Theme) => StyleSheet.create({
  section: { marginTop: 20 },
  header: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.borderLight },
  rankColumn: { width: RANK, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { fontSize: 15, fontWeight: '700', color: Theme.text },
  headerCounts: { flex: 1, minWidth: 0, fontSize: 12, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 18 },
  bar: { width: 6, borderRadius: 1 },
  spine: { position: 'absolute', left: RANK / 2 - 1, top: 0, bottom: 0, width: 2 },
  spineFirst: { top: 14 },
  dayLabel: { paddingLeft: RANK + GAP, paddingTop: 14, paddingBottom: 2, fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  entry: { paddingBottom: 6 },
  head: { flexDirection: 'row', alignItems: 'center', gap: GAP, minHeight: 44 },
  node: { width: 16, height: 16, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  halo: { width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center', margin: -4 },
  headTitle: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
  titlePress: { flexShrink: 1, minHeight: 44, justifyContent: 'center', paddingVertical: 4 },
  title: { fontSize: 15, fontWeight: '700', color: Theme.text, lineHeight: 20 },
  pill: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 6 },
  pillText: { fontSize: 11, fontWeight: '500', lineHeight: 16 },
  body: { marginLeft: RANK + GAP },
  meta: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 6, minHeight: 32 },
  metaPress: { flexDirection: 'row', alignItems: 'center', gap: 3, minHeight: 44 },
  metaText: { fontSize: 12.5, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  workspace: { flexShrink: 1 },
  polish: { marginTop: 4, borderLeftWidth: 2, borderLeftColor: Theme.borderLight, paddingLeft: 4 },
  polishHead: { flexDirection: 'row', alignItems: 'center', gap: 5, minHeight: 44, paddingLeft: 6 },
  label: { fontSize: 11, fontWeight: '600', color: Theme.textDim, letterSpacing: 0.5, fontVariant: ['tabular-nums'] },
  labelCount: { fontWeight: '400' },
}));
