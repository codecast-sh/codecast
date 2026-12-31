// A priority on the phone (`pri-N`), the list's row made bigger as web's
// priority page is: its title whole, ten days of typing across the screen
// with the day under each, then every item (its sessions, tasks and plans,
// best first, then its low-priority tasks as quiet lines, then its completed
// ones as the Completed timeline; components/priorities/Items), and the
// owner's corrections to the pass. A priority a session runs shows its goal
// whole under the title, condition by condition (the list's goal line holds
// one line of it). On its owner's screen of a priority its
// own session runs, Go to orchestrator session under the goal opens that session's
// screen; with none started, Start orchestrator opens the new session sheet. The header's line, beside "‹ Priorities",
// carries the owner's New session and the priority's ⋯ (Rename, the verbs for
// where it stands, New session, Copy pri-N, Copy link, Share…); a sleeping one
// says when it wakes under its title, an evaluating one when its session next
// checks its goal ("Evaluating · check in 2d"). Store-fed: priorities.show feeds priorityDetails (web
// hooks/usePriorityDetail), which holds the full items where the list row's
// are partial; the workspace list's row paints until the detail lands, and
// the store's task rows are laid over it (web lib/priorityDetail). The model
// is web's lib/priorityList, so states and order match web.
import { useCallback, useMemo } from 'react';
import { ScrollView, StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import Feather from '@expo/vector-icons/Feather';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, Spacing, themedStyles, useTheme } from '@/constants/Theme';
import { api as _api } from '@codecast/convex/convex/_generated/api';
import { effectivePriorityOrder, progressReset, type PriorityHistory, type PriorityRow } from '@codecast/shared/contracts/priorities';
import { useStoredQuery } from '@codecast/web/hooks/useStoredQuery';
import { useCoarseNow } from '@codecast/web/hooks/useCoarseNow';
import { useWorkspaceCollection } from '@codecast/web/hooks/useWorkspaceCollection';
import { usePriorityModel } from '@codecast/web/hooks/usePriorityModels';
import { LIST_DAYS, finishedSessions, leftoverModel, lastDays, localDayKey } from '@codecast/web/lib/priorityList';
import { prioritySig } from '@codecast/web/lib/priorities';
import { evaluatingBadge, rowBadge } from '@/lib/prioritiesList';
import { usePriorityDetail, useSyncPriorityDetail } from '@codecast/web/hooks/usePriorityDetail';
import { usePriorityShips } from '@codecast/web/hooks/usePriorityShips';
import type { PriorityView } from '@codecast/web/lib/priorityDetail';
import { ObjectHeader, ObjectMissing, SectionLabel, objectStyles } from '@/components/objects/ObjectParts';
import { DayStrip, PendingMark, newSession, priorityMenuSheet, writes, type OwnOf } from '@/components/priorities/PriorityParts';
import { ItemList } from '@/components/priorities/Items';
import { DiscussButton, GoalSection, OpenSessionButton, StartOrchestratorButton } from '@/components/priorities/PriorityGoalLine';

const api = _api as any;

const shortDate = (at: number) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export default function PriorityScreen() {
  const Theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const ref = String(id ?? '').toLowerCase();
  const feed = useSyncPriorityDetail(ref || null);
  const row = usePriorityDetail(ref || null);
  // A refusal wins over whatever the store held: merged, rewritten, or no longer the viewer's to read.
  if (feed.refused) return <ObjectMissing what="Priority" id={ref} loading={false} />;
  if (!row) {
    if (feed.error) {
      return (
        <>
          <ObjectHeader type="priority" shortId={ref} title={ref} />
          <RNView style={styles.center} testID="priority-error">
            <Feather name="alert-triangle" size={26} color={Theme.textMuted0} />
            <RNText style={styles.centerText}>This priority didn't load</RNText>
            <TouchableOpacity onPress={feed.retry} style={styles.retry} accessibilityRole="button">
              <RNText style={styles.retryText}>Try again</RNText>
            </TouchableOpacity>
          </RNView>
        </>
      );
    }
    return <ObjectMissing what="Priority" id={ref} loading={!feed.ready} />;
  }
  return <PriorityBody key={row._id} row={row} />;
}

function PriorityBody({ row }: { row: PriorityView }) {
  const Theme = useTheme();
  const now = useCoarseNow(30_000);
  // Its sessions' pushes to main and where they went live: History's change log, read only here.
  const shipped = usePriorityShips(row.short_id);
  const days = useMemo(() => lastDays(LIST_DAYS, now), [now]);
  const todayIndex = days.indexOf(localDayKey(now));
  // Typing per day is computed on read (no table to mirror): an enrichment beside the row. The same call as the
  // Priorities screen (every workspace), so opened from it this shares that subscription rather than adding one.
  const history = useStoredQuery(
    api.priorities.history,
    { days: LIST_DAYS, tz_offset_minutes: new Date().getTimezoneOffset() },
  ).data as PriorityHistory | undefined;
  // Needs you exactly when the phone's own inbox files a session under Needs You.
  const model = usePriorityModel(row, history, days, 'phone');
  // The owner's active priorities in this workspace, from the list the store holds: where a move, a merge or a session can go.
  const listed = useWorkspaceCollection<PriorityRow>('priorities', prioritySig);
  const own = useCallback<OwnOf>((r) => effectivePriorityOrder(listed.filter((x) => x.mine && x.workspace === r.workspace && x.status === 'active')), [listed]);
  const menu = priorityMenuSheet(row, own, undefined, finishedSessions(row.status === 'done' ? leftoverModel(model) : model)).items.filter((i) => i.label !== 'Copy link');
  const pending = row.correction_pending;
  const badge = rowBadge(row, now) ?? evaluatingBadge(row, now);

  return (
    <>
      <ObjectHeader
        type="priority"
        shortId={row.short_id}
        title={row.title}
        menu={menu}
        actions={row.mine ? [{ icon: 'pencil-square-o', label: 'New session', onPress: () => newSession(row), testID: 'priority-new-session' }] : undefined}
        shareInMenu
      />
      <ScrollView style={objectStyles.container} contentContainerStyle={objectStyles.content} testID={`priority-screen-${row.short_id}`}>
        <RNText style={[objectStyles.title, styles.title]}>{row.title}</RNText>
        {(badge || pending) && (
          <RNView style={styles.badges}>
            {badge && <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.dim} testID="priority-badge">{badge}</RNText>}
            {pending && <PendingMark />}
          </RNView>
        )}

        {row.session_run || row.session_id || row.done_when?.trim() ? <GoalSection goal={row.done_when} evaluating={row.status === 'evaluating'} progress={row.progress} reset={progressReset(row.progress_history ?? [])} /> : null}

        {model.session ? (
          <RNView style={styles.openSession}>
            <OpenSessionButton session={model.session} />
            {/* The owner's alone, as on web: talk the goal over with the session that runs the priority. */}
            {row.mine ? <DiscussButton session={model.session} goal={!!row.done_when?.trim()} /> : null}
          </RNView>
        ) : <RNView style={styles.openSession}><StartOrchestratorButton row={row} /></RNView>}

        <DayStrip counts={model.counts} days={days} todayIndex={todayIndex} peak={Math.max(1, ...model.counts)} page />

        <RNView style={styles.items}>
          <ItemList model={model} now={now} own={own} page progress={row.progress_history} ships={shipped.ships} shipsCut={shipped.cut} />
        </RNView>

        {row.corrections.length > 0 && (
          <RNView style={objectStyles.section} testID="priority-corrections">
            <SectionLabel>Corrections</SectionLabel>
            <RNView style={objectStyles.list}>
              {row.corrections.map((c) => (
                <RNView key={c._id} style={[styles.correction, styles.correctionRow]}>
                  <RNView style={styles.correctionBody}>
                    <RNText style={styles.correctionText}>{c.text}</RNText>
                    <RNText style={styles.dim} numberOfLines={1}>
                      {c.status === 'pending' ? 'Waits for the next pass' : 'Applied'} · {shortDate(c.created_at)}
                    </RNText>
                  </RNView>
                  {/* The owner deletes one (web PriorityPage): later passes stop reading it. One still on its way deletes by its local id. */}
                  {row.mine ? (
                    <TouchableOpacity
                      style={styles.correctionDelete}
                      onPress={() => writes.deleteCorrection(c._id)}
                      accessibilityRole="button"
                      accessibilityLabel="Delete this correction"
                      testID={`priority-correction-delete-${c._id}`}
                    >
                      <Feather name="x" size={16} color={Theme.textDim} />
                    </TouchableOpacity>
                  ) : null}
                </RNView>
              ))}
            </RNView>
          </RNView>
        )}
      </ScrollView>
    </>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 10, backgroundColor: Theme.bg, padding: Spacing.xxl },
  centerText: { fontSize: 14, color: Theme.textMuted, textAlign: 'center' },
  retry: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, borderRadius: 8, backgroundColor: Theme.bgAlt, borderWidth: StyleSheet.hairlineWidth, borderColor: Theme.borderLight },
  retryText: { fontSize: 14, fontWeight: '500', color: Theme.accent },
  title: { marginBottom: Spacing.md },
  badges: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: -6, marginBottom: Spacing.md },
  dim: { fontSize: 12, color: Theme.textMuted, fontVariant: ['tabular-nums'] },
  items: { marginTop: Spacing.md },
  openSession: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: Spacing.md },
  correctionRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  correctionBody: { flex: 1, minWidth: 0, gap: 2 },
  correctionDelete: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: -Spacing.md + 4 },
  correction: { gap: 2, paddingHorizontal: Spacing.md, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: Theme.bgHighlight },
  correctionText: { fontSize: 14.5, color: Theme.text, lineHeight: 20 },
}));
