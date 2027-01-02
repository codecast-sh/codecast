// Where a conversation's move between machines stands, for the header strip on
// the web and the banner on the phone.
//
// A move ("Run here" / "Move to remote Mac") is a multi-step daemon pipeline —
// worktree transfer (remote only), then a resume on the destination. The store
// action (requestSessionMove → moveSessionToDevice) paints the move's
// sessionCommands row on the click; this reads it and the conversation's
// pipeline rows (lib/sessionCommands deviceMoveStatusOf) for the header strip.

import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { deviceDisplayName } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import type { Device } from "../lib/deviceRow";
import {
  conversationMigrationOf,
  effectiveRowStatus,
  isRowTerminal,
  landedUnstarted,
  MIGRATION_FAILED_LINGER_MS,
  migrationMoveView,
  MOVE_STEPS,
  MOVES_PAGE,
  ROW_STATUS_LABEL,
  settledAtOf,
  startSuperseded,
  type MigrationBatch,
  type MigrationBatchRow,
  type MigrationMoveView,
} from "../lib/migrationPlan";
import { DISPATCH_REFUSED, deviceMoveStatusOf, latestRestartRow, latestSessionCommand, requestSessionMove, sessionCommandTimedOut } from "../lib/sessionCommands";
import type { RestartPhase, RestartStage } from "./useSessionRestart";
import { useConversationCommands } from "./useSessionCommands";
import { useCoarseNow } from "./useCoarseNow";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";
import { useT } from "./useI18n";

/**
 * Live status of a device move for the conversation header strip, in the same
 * phase/stage vocabulary as useSessionRestart so the two share a renderer:
 * "restarting" (in flight) → "restored" (running on the destination; clears
 * after a moment) | "failed" (refused, daemon error, or nothing answered in
 * time; keeps a retry for a while). Idle costs nothing: the pipeline feed
 * mounts only mid-move.
 */
export function useDeviceMoveStatus(conversationId: string | undefined): {
  phase: RestartPhase;
  stage: RestartStage | null;
  failure: string | null;
  startedAt: number | null;
  restoredLabel: string | undefined;
  retry?: () => void;
  /** What `retry` does, when it is not the same move again. */
  retryLabel?: string;
  cancel?: () => void;
  /** Where the move is acted on when that is not for this session alone. */
  page?: { href: string; label: string };
  /** A move between a cloud host and a laptop: its place in MOVE_STEPS, the end of the wait for the turn, and the way to skip it. */
  step?: number;
  waitEndsAt?: number | null;
  /** Whether the turn is cut when that wait ends. */
  waitInterrupts?: boolean;
  /** `key` names the attempt it ends the wait of, so a review opened on one never acts on the next. */
  moveNow?: { key: string; dest: string; run: () => void };
} {
  const gesture = useInboxStore((s) =>
    conversationId ? latestSessionCommand(s.sessionCommands, (r) => r.conversation_id === conversationId && r.kind === "move") : undefined);
  const migration = useConversationMigration(conversationId, !!gesture && !gesture.to_remote && !gesture.confirmed_at);
  const open = !!gesture && !gesture.confirmed_at && gesture.result !== DISPATCH_REFUSED;
  // Tick fast only while the strip shows something; a settled move is idle.
  const busy = deviceMoveStatusOf(gesture, [], Date.now()).phase !== "idle" || (!!migration && !isRowTerminal(migration.row.status));
  const recentMigration = !!migration && Date.now() - settledAtOf(migration.row) < MIGRATION_FAILED_LINGER_MS;
  const now = useCoarseNow(busy || recentMigration ? 1_000 : 60_000);
  const rows = useConversationCommands(conversationId, open && !sessionCommandTimedOut(gesture!, now) && !migration);
  const { phase, stage, failure, resumed } = deviceMoveStatusOf(gesture, rows, now);
  const names = useMigrationNames(migration?.row);
  const t = useT();
  const view = migrationMoveView(migration, names, now, t);
  // A move back from a cloud host runs as a migration (sessionMigrations.runHere):
  // its row is the move's truth, and the click's own row only says it was asked.
  const migrationSpeaks = !!view && (!gesture || view.phase === "moving" || gesture.to_device_id === migration!.row.to_device_id || migration!.batch.created_at > gesture.requested_at);

  // The destination's resume landed: stamp the row confirmed, which every
  // reader of the move takes as "running there now". A click answered by a
  // migration settles with it: confirmed when it lands, dropped when it was
  // refused (a press while the move was already under way) or the move failed,
  // since the migration line says what happened. Two moves end with no line
  // and drop their click, or it would read as a move still starting: one that
  // was cancelled, and one that landed on a machine that never started the
  // session, once that notice has run out.
  const ended = !!gesture && !!migration && !view && migration.row.to_device_id === gesture.to_device_id && (
    effectiveRowStatus(migration.batch, migration.row) === "cancelled"
      // cancelled_at is the clock of the machine the person pressed on, as requested_at is.
      ? gesture.requested_at <= (migration.batch.cancelled_at ?? settledAtOf(migration.row))
      : landedUnstarted(migration.row) && gesture.requested_at < settledAtOf(migration.row));
  useWatchEffect(() => {
    if (!gesture || gesture.confirmed_at) return;
    if (ended) { useInboxStore.getState().dismissSessionCommand(gesture._id); return; }
    if (resumed && !migrationSpeaks) { useInboxStore.getState().confirmSessionCommand(gesture._id); return; }
    if (!migrationSpeaks || !view) return;
    if (view.phase === "done") useInboxStore.getState().confirmSessionCommand(gesture._id);
    else if (view.phase === "failed" || gesture.result === DISPATCH_REFUSED) useInboxStore.getState().dismissSessionCommand(gesture._id);
  }, [gesture, resumed, migrationSpeaks, ended, view?.phase]);

  // A restart asked for elsewhere has a line of its own, and a session that has
  // run since, or changed machines, has nothing left to start.
  const failedAt = view?.phase === "failed" ? settledAtOf(migration!.row) : null;
  const restarted = useInboxStore((s) => failedAt !== null && (latestRestartRow(s.sessionCommands, conversationId)?.requested_at ?? 0) > failedAt);
  const superseded = useInboxStore((s) => failedAt !== null && !!migration!.row.handed_off
    && startSuperseded(migration!.row, s.sessions[conversationId!] ?? (s.conversations[conversationId!] as any)));

  const batchId = migration?.batch.batch_id;
  return useMemo(() => {
    const idle = { phase: "idle" as RestartPhase, stage: null, failure: null, startedAt: null, restoredLabel: undefined };
    if (!conversationId) return idle;
    if (restarted || superseded) return idle;
    if (migrationSpeaks && view) return migrationStatus(view, migration!, names.dest, t);
    if (!gesture || ended || phase === "idle") return idle;
    const dest = gesture.to_label ?? gesture.to_device_id ?? "";
    return {
      phase: phase as RestartPhase,
      stage,
      failure,
      startedAt: gesture.requested_at,
      restoredLabel: `Session is now running on ${dest}`,
      retry: () => {
        if (!gesture.to_device_id) return;
        void requestSessionMove(conversationId, { device_id: gesture.to_device_id, is_remote: !!gesture.to_remote, label: dest }).catch(() => {});
      },
    };
  }, [conversationId, gesture, phase, stage?.label, stage?.tone, failure, migrationSpeaks, ended, view?.phase, view?.label, (view as any)?.detail, (view as any)?.tone, (view as any)?.cancellable, (view as any)?.startedAt, (view as any)?.step, (view as any)?.waitEndsAt, (view as any)?.canMoveNow, (view as any)?.interrupts, (view as any)?.attempt, (view as any)?.recovery, restarted, superseded, (view as any)?.page, names.dest, batchId, migration?.row.migration_id, migration?.row.attempt, t]);
}

function migrationStatus(view: MigrationMoveView, m: { batch: MigrationBatch; row: MigrationBatchRow }, dest: string, t: ReturnType<typeof useT>) {
  const batchId = m.batch.batch_id;
  const store = () => useInboxStore.getState();
  if (view.phase === "done") return { phase: "restored" as RestartPhase, stage: null, failure: null, startedAt: null, restoredLabel: view.label };
  if (view.phase === "landed") {
    return { phase: "restarting" as RestartPhase, stage: { label: view.label, tone: "warn" as const }, failure: null, startedAt: null, restoredLabel: undefined,
      step: MOVE_STEPS.indexOf("Start") };
  }
  if (view.phase === "failed") {
    return { phase: "failed" as RestartPhase, stage: null, failure: view.label, startedAt: null, restoredLabel: undefined,
      retry: view.recovery === "start" ? () => void store().startMovedSession(batchId, m.row.migration_id, m.row.attempt).catch(() => {})
        : view.recovery === "retry" ? () => void store().retryMigrationBatch(batchId).catch(() => {}) : undefined,
      retryLabel: view.recovery === "start" ? t("Start there") : undefined,
      page: view.page ? { href: view.page, label: view.page === MOVES_PAGE ? t("All sessions") : t("Review") } : undefined };
  }
  return {
    phase: "restarting" as RestartPhase,
    stage: { label: view.detail ? `${view.label} · ${view.detail}` : view.label, tone: view.tone },
    failure: null,
    startedAt: view.startedAt,
    restoredLabel: undefined,
    page: view.page ? { href: view.page, label: t("All sessions") } : undefined,
    cancel: view.cancellable ? () => void store().cancelResourceOffload(batchId).catch(() => {}) : undefined,
    step: view.step,
    waitEndsAt: view.waitEndsAt,
    waitInterrupts: view.interrupts,
    moveNow: view.canMoveNow ? {
      key: `${batchId}:${view.attempt}`,
      dest,
      // A refusal raises the dispatch-failure notice.
      run: () => void store().moveMigrationNow(batchId, view.attempt).catch(() => {}),
    } : undefined,
  };
}

/**
 * The conversation's newest migration (a move between a cloud host and a
 * laptop), read from the store. The batch list is fed only while one could be
 * under way: the conversation carries a migration fence, the caller has a
 * move in flight (`asked`), or the cached copy still shows one running, or
 * landed on a machine that has yet to start the session.
 */
export function useConversationMigration(conversationId: string | undefined, asked = false): { batch: MigrationBatch; row: MigrationBatchRow } | null {
  const fenced = useInboxStore((s) =>
    conversationId ? !!(s.sessions[conversationId]?.migration_batch_id ?? (s.conversations[conversationId] as any)?.migration_batch_id) : false);
  const sig = useInboxStore((s) => {
    const m = conversationMigrationOf(s.migrationBatches, conversationId);
    return m ? [m.batch.batch_id, m.batch.cancelled_at, m.batch.wait_for_idle_ms, m.batch.interrupt_on_timeout, m.batch.move_now_attempt, m.row.attempt, m.row.rereads_wait, m.row.status, m.row.stage, m.row.waiting_on, m.row.error, m.row.started_at, m.row.finished_at, m.row.updated_at].join("|") : "";
  });
  const cached = useMemo(() => conversationMigrationOf(useInboxStore.getState().migrationBatches, conversationId), [conversationId, sig]);
  // After the handoff the destination can still answer, and only the feed brings that.
  const live = !!cached && (landedUnstarted(cached.row) || (cached.row.status === "failed" && cached.row.handed_off)
    ? Date.now() - settledAtOf(cached.row) < MIGRATION_FAILED_LINGER_MS
    : !isRowTerminal(effectiveRowStatus(cached.batch, cached.row)));
  useSyncCollection("migrationBatches", (api as any).sessionMigrations.listBatches, conversationId && (fenced || asked || live) ? {} : "skip");
  return cached;
}

/** Every recent move, newest first, fed while mounted: the phone's list (web's is settings/migrate). Null until it is known. */
export function useMoveBatches(): MigrationBatch[] | null {
  const batches = useInboxStore((s) => s.migrationBatches);
  useSyncCollection("migrationBatches", (api as any).sessionMigrations.listBatches, {});
  return useMemo(() => batches && [...batches].sort((a, b) => b.created_at - a.created_at), [batches]);
}

/** Display names for the machines a migration row names. */
function useMigrationNames(row: MigrationBatchRow | undefined) {
  const roster = useInboxStore((s) => s.machineRoster as Device[]);
  return useMemo(() => {
    const name = (id: string | null | undefined, fallback: string) => {
      const d = id ? roster?.find((r) => r.device_id === id) : undefined;
      return d ? deviceDisplayName(d) : fallback;
    };
    return {
      dest: name(row?.to_device_id, "the other machine"),
      from: name(row?.from_device_id, "the cloud host"),
      executor: name(row?.executor_device_id, "the moving machine"),
    };
  }, [roster, row?.to_device_id, row?.from_device_id, row?.executor_device_id]);
}

/**
 * The move a conversation is in, for the device menu: where it is heading and
 * a word on how far it got. A migration (back from a cloud host) reports its
 * phase; a plain move only that it is under way.
 */
export function useMoveInFlight(conversationId: string): { to_device_id: string; label: string } | null {
  const t = useT();
  const m = useConversationMigration(conversationId);
  const gesture = useInboxStore((s) => latestSessionCommand(s.sessionCommands, (r) => r.conversation_id === conversationId && r.kind === "move"));
  if (m && !isRowTerminal(effectiveRowStatus(m.batch, m.row))) {
    return { to_device_id: m.row.to_device_id, label: m.batch.cancelled_at ? t("cancelling") : ROW_STATUS_LABEL[m.row.status] };
  }
  if (gesture?.to_device_id && deviceMoveStatusOf(gesture, [], Date.now()).phase === "restarting") {
    return { to_device_id: gesture.to_device_id, label: "starting" };
  }
  return null;
}
