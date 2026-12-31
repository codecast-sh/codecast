// The moves of sessions between machines, newest first: each batch with where
// every session in it stands. Cancel and Run again act on several sessions, so
// each first names the ones it touches. A move that frees a machine is taken up
// again from its review; a session already handed over is started from its own screen.
import { ScrollView, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import { Text } from '@/components/Themed';
import { Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { appAlert } from '@/lib/popups';
import { ActionButton, LinkRow, ObjectMissing, SectionLabel, objectStyles } from '@/components/objects/ObjectParts';
import { useMoveBatches } from '@codecast/web/hooks/useDeviceMoveStatus';
import { useT } from '@codecast/web/hooks/useI18n';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { batchAwaitingEcho, effectiveRowStatus, isRowActive, landedLabel, landedUnstarted, ROW_STATUS_LABEL, type MigrationBatch, type MigrationBatchRow } from '@codecast/web/lib/migrationPlan';
import { runsAgain } from '@codecast/shared/contracts/moveRehearsal';
import { deviceDisplayName } from '@codecast/shared/contracts';

const NAMED = 8;

export function MoveBatches() {
  const batches = useMoveBatches();
  const t = useT();
  if (!batches) return <ObjectMissing what="Moves" loading />;
  return (
    <ScrollView style={objectStyles.container} contentContainerStyle={objectStyles.content} testID="moves">
      {batches.length === 0 && <Text style={objectStyles.empty}>{t('No moves')}</Text>}
      {batches.map((b) => <Batch key={b.batch_id} b={b} />)}
    </ScrollView>
  );
}

function Batch({ b }: { b: MigrationBatch }) {
  const Theme = useTheme();
  const t = useT();
  const dest = useInboxStore((s) => {
    const d = (s.machineRoster as Array<{ device_id: string }>).find((m) => m.device_id === b.to_device_id);
    return d ? deviceDisplayName(d as never) : null;
  }) ?? t('the other machine');
  const titleOf = (r: MigrationBatchRow) => r.title || r.short_id || t('Untitled session');
  const running = b.state === 'running';
  // What the runner has not stopped yet can still be called off.
  const stoppable = running && !b.cancelled_at && !batchAwaitingEcho(b) ? b.rows.filter((r) => r.status === 'queued' || r.status === 'waiting_idle') : [];
  const again = running || b.resource_offload || !b.failed ? [] : b.rows.filter(runsAgain);
  const review = !running && b.failed && b.resource_offload ? b.rows.find((r) => r.from_device_id)?.from_device_id : null;
  const ask = (title: string, rows: MigrationBatchRow[], keep: string, run: () => Promise<unknown>) => {
    const names = rows.slice(0, NAMED).map(titleOf);
    if (rows.length > NAMED) names.push(t('and {count} more', { count: rows.length - NAMED }));
    appAlert(title, names.join('\n'), [{ text: keep, style: 'cancel' }, { text: title, style: 'destructive', onPress: () => { void run().catch(() => {}); } }]);
  };
  const tone = (status: string) => (status === 'done' ? Theme.green : status === 'failed' ? Theme.red : isRowActive(status) ? Theme.cyan : Theme.textMuted0);
  return (
    <View style={styles.batch} testID={`move-${b.batch_id}`}>
      <SectionLabel>{t('To {dest}', { dest })}</SectionLabel>
      <View style={objectStyles.list}>
        {b.rows.map((r) => {
          const status = effectiveRowStatus(b, r);
          // Handed over, but not running there: never drawn as done.
          const landed = landedUnstarted(r);
          const said = landed ? landedLabel(r, dest, t) : r.error ?? (isRowActive(status) ? r.stage : status === 'queued' ? r.waiting_on : null);
          return (
            <View key={r.migration_id}>
              <LinkRow icon={landed ? 'clock-o' : status === 'done' ? 'check-circle' : status === 'failed' ? 'times-circle' : 'circle-o'} color={landed ? Theme.accent : tone(status)} title={titleOf(r)} meta={landed ? undefined : ROW_STATUS_LABEL[status]}
                onPress={() => router.push(`/session/${r.conversation_id}` as never)} testID={`move-session-${r.conversation_id}`} />
              {said ? <Text style={[styles.said, !landed && !!r.error && { color: Theme.red }]}>{said}</Text> : null}
            </View>
          );
        })}
      </View>
      {(stoppable.length > 0 || again.length > 0 || review) && (
        <View style={objectStyles.verbs}>
          {stoppable.length > 0 && <ActionButton icon="times" label={t('Cancel {count}', { count: stoppable.length })} color={Theme.orange} testID={`move-cancel-${b.batch_id}`}
            onPress={() => ask(t('Cancel {count}', { count: stoppable.length }), stoppable, t('Keep moving'), () => useInboxStore.getState().cancelResourceOffload(b.batch_id))} />}
          {again.length > 0 && <ActionButton icon="refresh" label={t('Run {count} again', { count: again.length })} color={Theme.accent} testID={`move-again-${b.batch_id}`}
            onPress={() => ask(t('Run {count} again', { count: again.length }), again, t('Not now'), () => useInboxStore.getState().retryMigrationBatch(b.batch_id))} />}
          {review ? <ActionButton icon="list" label={t('Review')} color={Theme.accent} testID={`move-review-${b.batch_id}`}
            onPress={() => router.push(`/offload/${encodeURIComponent(review)}` as never)} /> : null}
        </View>
      )}
    </View>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  batch: { marginBottom: Spacing.lg },
  said: { fontSize: 12, lineHeight: 16, color: Theme.textMuted, paddingHorizontal: 12, paddingBottom: 10 },
}));
