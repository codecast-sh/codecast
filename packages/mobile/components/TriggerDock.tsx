import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import * as Haptics from 'expo-haptics';
import { appAlert, showActionSheet } from '@/lib/popups';
import { Text as RNText } from '@/components/Themed';
import { useRouter } from 'expo-router';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { usePausedRunGoing } from '@codecast/web/hooks/usePausedRunGoing';
import { taskDisplayTitle, isTriggerFailing, runNowOffered, triggerEndWords, type TriggerRow, type TaskRow } from '@codecast/web/components/triggerTasks';
import { describeTaskCadence, fmtClock, taskStateLabel } from '@codecast/web/components/triggerCadence';

// The phone's armed schedules — the twin of GlobalSessionPanel's TriggerDock.
// The sessions those schedules quietly drive are absorbed behind them (see
// partitionTriggerInbox). The inbox footer's one line holds their count, how
// many outcomes landed unread and a red tint when one failed (app/(tabs)/
// inbox.tsx); opened, these rows show one schedule each, with when it next
// fires: a tap opens its trigger screen (app/trigger/[id]) and a long press
// holds its verbs and the conversation behind it. CLOSING stamps the read
// watermark (stampTriggersSeen) — while open the per-row "new" pills stay
// visible, matching desktop.

// Cadence chip text: recurring/event read off the task fields ("every 7d",
// "on PR comment"); a one-time schedule shows WHEN it fires instead of the
// generic "one-time".
function cadenceLabel(task: TaskRow): string {
  if (task.schedule_type === 'once') return task.run_at ? fmtClock(task.run_at) : 'one-time';
  return describeTaskCadence(task);
}

/** The schedules' outcomes are read. Stamped on COLLAPSE, not open: the
 *  per-row "new" pills are derived from schedules_seen_at, so stamping on open
 *  would erase them the moment the roster appeared. */
export function stampTriggersSeen(): void {
  useInboxStore.getState().updateClientUI({ schedules_seen_at: Date.now() });
}

export function TriggerRows({ rows }: { rows: TriggerRow[] }) {
  useTheme();
  const router = useRouter();
  const ending = triggerEndWords('cancel', 'Trigger');
  const now = useCoarseNow(30_000);

  // Long-press: the trigger's verbs, through the same store action as web
  // (the row flips locally, the dispatch runs the mutation).
  const manage = ({ task, openId }: TriggerRow) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const act = useInboxStore.getState().triggerAction;
    const paused = task.status === 'paused';
    showActionSheet(taskDisplayTitle(task), [
      ...(openId ? [{ label: 'Open session', onPress: () => router.push(`/session/${openId}`) }] : []),
      ...(runNowOffered(task) ? [{ label: 'Run now', onPress: () => act(task._id, 'runNow') }] : []),
      { label: paused ? 'Resume' : 'Pause', onPress: () => act(task._id, paused ? 'resume' : 'pause') },
      {
        label: ending.label,
        destructive: true,
        onPress: () => appAlert(ending.ask, taskDisplayTitle(task), [
          { text: 'Keep', style: 'cancel' },
          { text: ending.label, style: 'destructive', onPress: () => act(task._id, 'cancel') },
        ]),
      },
    ]);
  };

  if (rows.length === 0) return null;

  return (
    <RNView style={styles.rows}>
      {rows.map((row) => {
        const { task } = row;
        const countdown =
          task.status === 'scheduled' && task.run_at !== undefined ? taskStateLabel(task, now) : null;
        return (
          <TouchableOpacity
            key={task._id}
            style={styles.row}
            activeOpacity={0.6}
            onPress={() => router.push(`/trigger/${task.short_id ?? task._id}` as never)}
            onLongPress={() => manage(row)}
            delayLongPress={350}
          >
            <RNView style={styles.rowMain}>
              {isTriggerFailing(task) && <RNView style={styles.failDot} />}
              <RunDot task={task} />
              <RNText style={styles.rowTitle} numberOfLines={1}>
                {taskDisplayTitle(task)}
              </RNText>
              {row.unread && (
                <RNView style={styles.rowNewPill}>
                  <RNText style={styles.rowNewPillText}>new</RNText>
                </RNView>
              )}
            </RNView>
            <RNView style={styles.rowMeta}>
              <RNView style={styles.cadenceChip}>
                <RNText style={styles.cadenceChipText} numberOfLines={1}>{cadenceLabel(task)}</RNText>
              </RNView>
              {countdown && <RNText style={styles.rowCountdown}>{countdown}</RNText>}
            </RNView>
          </TouchableOpacity>
        );
      })}
    </RNView>
  );
}

/** The green dot of a trigger with a run going, a running one or a paused one whose run goes on, in the failure dot's place and size. */
function RunDot({ task }: { task: TaskRow }) {
  const pausedRunLive = usePausedRunGoing(task);
  return task.status === 'running' || pausedRunLive ? <RNView style={styles.liveDot} /> : null;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  rows: {
    backgroundColor: Theme.bgAlt,
  },
  row: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: Theme.borderLight,
  },
  rowMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  failDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Theme.red,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Theme.green,
  },
  rowTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
    color: Theme.text,
  },
  rowNewPill: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 8,
    backgroundColor: Theme.orange + '22',
  },
  rowNewPillText: {
    fontSize: 9,
    fontWeight: '700',
    color: Theme.orange,
    textTransform: 'uppercase',
  },
  rowMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 3,
  },
  cadenceChip: {
    paddingHorizontal: 7,
    paddingVertical: 1,
    borderRadius: 6,
    backgroundColor: Theme.bgHighlight,
    maxWidth: 160,
  },
  cadenceChipText: {
    fontSize: 11,
    color: Theme.textMuted,
    fontWeight: '500',
  },
  rowCountdown: {
    fontSize: 11,
    color: Theme.textMuted0,
    fontWeight: '500',
  },
}));
