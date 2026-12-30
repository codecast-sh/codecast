// What the phone's Priorities list (app/priorities.tsx), a priority's screen
// (app/priority/[id].tsx) and the Completed timeline share beside a
// priority's items (components/priorities/Items): the ten-day strip, the ⋯
// and the priority's menu (with its Snooze, Hide and New session), and "correction pending". The words and choices
// are lib/prioritiesList's; every press opens a native screen or runs web's
// write (lib/priorityWrites).
import { StyleSheet, TouchableOpacity, View as RNView } from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import * as Haptics from 'expo-haptics';
import { Text as RNText } from '@/components/Themed';
import { CHROME_FONT_CAP, themedStyles, useTheme } from '@/constants/Theme';
import { CODECAST_BASE_URL } from '@codecast/shared/entities';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import { itemsOf, type ItemLine } from '@codecast/web/lib/priorityList';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { holdSessions } from '@codecast/web/lib/holdSessions';
import { openSubtasksOf } from '@codecast/web/lib/taskActions';
import { convex } from '@/lib/convex';
import { priorityHref } from '@codecast/web/lib/priorities';
import { priorityWrites } from '@codecast/web/lib/priorityWrites';
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { newSessionPrompt } from '@codecast/shared/contracts/priorityNewSession';
import { getUndoHistory, pushUndo, showUndoToast } from '@platform/engine';
import { appAlert, appPrompt, showActionSheet } from '@/lib/popups';
import { copyToClipboard } from '@/lib/clipboard';
import { clearFinishedAlert, dayBar, dayLabel, moveToItems, priorityMenu, snoozeItems, type ItemStore, type MenuUi } from '@/lib/prioritiesList';
import { openCompose } from '@/lib/compose';
import { finishSessions, holdKill } from '@/lib/undoBar';
import { killLosses, offersDone, reviewedKill } from '@/lib/sessionVerbs';
import { readStopLosses } from '@codecast/web/lib/stopLosses';
import type { KillReviewFacts, StopLossesById } from '@codecast/web/components/consequential/killReview';
import type { TaskRow } from '@codecast/web/components/triggerTasks';

/** The owner's writes; a refusal puts the paint back and says the server's reason. */
export const writes = priorityWrites((message, error) => { if (!wasDispatchFailureReported(error)) appAlert("Couldn't save that", message); });

/**
 * The store's own undoable actions an item's ⋯ presses (web ItemActions), read when pressed. A session's write
 * patches its inbox row, so one the store does not hold is fetched in first (web lib/holdSessions).
 */
const held = (ids: string[], write: (ids: string[]) => void) => { void holdSessions(convex, ids).then((h) => { if (h.length) write(h); }); };
/** The same, with the server's word on what stopping them loses: their rows here may be thin, their workers unknown. */
const heldToFinish = async (ids: string[]): Promise<{ ids: string[]; losses: StopLossesById }> => {
  const [h, losses] = await Promise.all([holdSessions(convex, ids), readStopLosses(convex, ids)]);
  const st = useInboxStore.getState();
  return { ids: h.filter((id) => offersDone(rowOf(st, id))), losses };
};
const factsOf = (st: { pendingMessages?: unknown }, losses: StopLossesById): KillReviewFacts => ({ pending: st.pendingMessages as KillReviewFacts['pending'], losses });
const tasksOf = (st: { agentTasks?: unknown }) => Object.values(st.agentTasks ?? {}) as TaskRow[];
/** The row holdSessions found: the inbox's, else the conversation's. */
const rowOf = (st: any, id: string) => st.sessions[id] ?? st.conversations[id];
export const itemStore: ItemStore = {
  snoozeSession: (id, until) => held([id], () => useInboxStore.getState().snoozeSession(id, until)),
  finishSession: (id) => void heldToFinish([id]).then(({ ids, losses }) => {
    if (!ids.length) return;
    const st = useInboxStore.getState();
    reviewedKill(rowOf(st, id), tasksOf(st), {
      sessions: st.sessions,
      facts: factsOf(st, losses),
      hold: holdKill,
      ask: (review, confirm) => appAlert(review.title, review.message, [
        { text: review.keep, style: 'cancel' },
        { text: review.confirm, style: 'destructive', onPress: confirm },
      ]),
    });
  }),
  finishSessions: (ids) => held(ids, finishSessions),
  updateTask: (ref, fields) => useInboxStore.getState().updateTask(ref, fields),
  closeTask: (ref, status) => {
    // The phone's close guard (app/task/[id] closeWithGuard): a parent with open subtasks asks which to close.
    const st = useInboxStore.getState();
    const task = (Object.values(st.tasks) as Array<{ _id: string; short_id: string }>).find((t) => t.short_id === ref);
    const open = task ? openSubtasksOf(task._id) : [];
    if (!open.length) { void st.updateTask(ref, { status }); return; }
    const verb = status === 'done' ? 'Close' : 'Drop';
    showActionSheet(`${open.length} open subtask${open.length === 1 ? '' : 's'}`, [
      { label: `${verb} subtasks too`, onPress: () => { void useInboxStore.getState().updateTask(ref, { status, subtask_resolution: 'cascade' }); } },
      { label: `${verb} only this`, onPress: () => { void useInboxStore.getState().updateTask(ref, { status, subtask_resolution: 'only_parent' }); } },
    ]);
  },
  updatePlan: (ref, fields) => useInboxStore.getState().updatePlan(ref, fields),
};

/** The owner's active priorities in the same workspace, in order: where a move, a merge or a session can go. */
export type OwnOf = (row: PriorityRow) => PriorityRow[];

// ── Ten days ────────────────────────────────────────────────────────────

/**
 * Ten days of typing as bars shaded by how much was typed, on one scale
 * (`peak`), today outlined. A list row's are thin; `page` spreads them across
 * the screen with the day under each.
 */
export function DayStrip({ counts, days, todayIndex, peak, page }: { counts: number[]; days: readonly string[]; todayIndex: number; peak: number; page?: boolean }) {
  const Theme = useTheme();
  const max = page ? 48 : 20;
  const total = counts.reduce((a, b) => a + b, 0);
  return (
    <RNView style={page ? styles.pageStrip : styles.listStrip} accessible accessibilityLabel={`${counts[todayIndex] ?? 0} messages today, ${total} in ${counts.length} days`} testID={page ? 'priority-days' : undefined}>
      {counts.map((c, i) => {
        const { height, opacity } = dayBar(c, peak, max);
        const today = i === todayIndex;
        const bar = (
          <RNView style={[styles.bar, { height, opacity }, { backgroundColor: c > 0 ? Theme.green : Theme.borderLight }, today && { borderWidth: 1, borderColor: Theme.green }]} />
        );
        if (!page) return <RNView key={days[i] ?? i} style={[styles.listDay, { height: max }]}>{bar}</RNView>;
        return (
          <RNView key={days[i] ?? i} style={styles.pageDay}>
            <RNView style={[styles.pageBarBox, { height: max }]}>{bar}</RNView>
            <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} numberOfLines={1} style={[styles.dayText, today && { color: Theme.text, fontWeight: '600' }]}>
              {dayLabel(days[i] ?? '', today)}
            </RNText>
          </RNView>
        );
      })}
    </RNView>
  );
}

// ── Menus ───────────────────────────────────────────────────────────────

/** A ⋯ button, 44pt, always shown: a finger has no hover to reveal it. */
export function More({ label, onPress, testID }: { label: string; onPress: () => void; testID: string }) {
  const Theme = useTheme();
  return (
    <TouchableOpacity onPress={onPress} style={styles.more} accessibilityRole="button" accessibilityLabel={label} testID={testID}>
      <Feather name="more-horizontal" size={16} color={Theme.textDim} />
    </TouchableOpacity>
  );
}

/** New session: the new-session composer for new work under the priority, filed under it and prefilled with web's prompt. */
export const newSession = (row: Pick<PriorityRow, 'short_id'>) => openCompose(newSessionPrompt(row), [], { priority: row.short_id });

/** Hide a done or closed priority from the Completed timeline, with Undo on the undo bar (its screen's ⋯ shows it again later). */
function hideFromTimeline(row: Pick<PriorityRow, 'short_id'>) {
  const label = 'Hidden from the timeline';
  const set = (archived: boolean) => () => { writes.archive(row.short_id, archived); return { ok: true as const, applied: 1, skipped: 0 }; };
  set(true)();
  const id = pushUndo({ label, undo: set(false), redo: set(true) });
  if (getUndoHistory().head === id) showUndoToast(label);
}

const renamePrompt = (title: string, save: (next: string) => void) => appPrompt('Rename priority', {
  defaultValue: title,
  confirm: 'Rename',
  accepts: (t) => !!t.trim() && t.trim() !== title,
  onSubmit: (t) => { const next = t.trim(); if (next && next !== title) save(next); },
});

/**
 * The priority's ⋯ as a sheet (lib/prioritiesList priorityMenu), each row's follow-up wired: `open` is left out on the priority's own screen.
 * `finished` is what Clear finished… ends (web lib/priorityList finishedSessions over the row's items, or a Completed entry's leftovers).
 */
export function priorityMenuSheet(row: PriorityRow, own: OwnOf, open?: () => void, finished: readonly ItemLine[] = []): { title: string; items: ReturnType<typeof priorityMenu>['items'] } {
  const ownRows = own(row);
  const ui: MenuUi = {
    open,
    rename: () => renamePrompt(row.title, (next) => writes.renamePriority(row.short_id, next)),
    moveTo: () => showActionSheet('Move to', moveToItems(row, ownRows, writes)),
    snooze: () => showActionSheet('Snooze until', snoozeItems(row, writes, Date.now())),
    mergeInto: () => showActionSheet('Merge into', ownRows.filter((r) => r.short_id !== row.short_id).map((into) => ({
      label: `${into.rank ?? ''} ${into.title}`.trim(),
      onPress: () => {
        // As web's merge ledger counts it (controls mergeLedger): its items, and its sessions.
        const n = itemsOf(row).length;
        const s = row.session_count;
        appAlert('Merge priority?', `${row.title} ends and its ${n} ${n === 1 ? 'item' : 'items'} and ${s} ${s === 1 ? 'session' : 'sessions'} move into ${into.title}. There is no undo.`, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Merge', style: 'destructive', onPress: () => writes.merge(row.short_id, into.short_id) },
        ]);
      },
    }))),
    hide: () => hideFromTimeline(row),
    newSession: () => newSession(row),
    clearFinished: finished.length ? {
      count: finished.length,
      press: () => {
        // Their rows come in first, so the confirm can say what ending them would lose.
        void heldToFinish(finished.map((s) => s.id)).then(({ ids, losses }) => {
          if (!ids.length) return;
          const st = useInboxStore.getState();
          const a = clearFinishedAlert(finished.filter((s) => ids.includes(s.id)), itemStore, killLosses(ids.map((id) => rowOf(st, id)), tasksOf(st), st.sessions, factsOf(st, losses)));
          appAlert(a.title, a.message, a.buttons);
        });
      },
    } : undefined,
    copyLink: () => { void copyToClipboard(CODECAST_BASE_URL + priorityHref(row.short_id)); void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success); },
  };
  return priorityMenu(row, ownRows, writes, ui);
}

/** "correction pending": the person's correction waits for the next pass. */
export function PendingMark() {
  return <RNText maxFontSizeMultiplier={CHROME_FONT_CAP} style={styles.pending}>correction pending</RNText>;
}

const styles = themedStyles((Theme) => StyleSheet.create({
  listStrip: { flexDirection: 'row', alignItems: 'flex-end', gap: 2 },
  listDay: { width: 6, justifyContent: 'flex-end' },
  pageStrip: { flexDirection: 'row', alignItems: 'flex-end', gap: 4 },
  pageDay: { flex: 1, alignItems: 'center', gap: 4 },
  pageBarBox: { alignSelf: 'stretch', justifyContent: 'flex-end' },
  bar: { borderRadius: 2, alignSelf: 'stretch' },
  // Wider than its column, centred on it, so "Today" stays on one line.
  dayText: { width: 44, textAlign: 'center', fontSize: 10, color: Theme.textDim, fontVariant: ['tabular-nums'] },
  more: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  pending: { fontSize: 11.5, color: Theme.textDim },
}));
