// The resource monitor's live data: machine reports (machineResources feed)
// joined to the device roster, the managed fleet as ResourceSessions, the
// planner's suggestion per pressured laptop, and resource runs read off the
// migration batches. Everything renders from the store; this hook only joins.
import { sampledMigrationCandidates } from "../lib/sampledMigration";
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { type MachineResourceSnapshot, type ResourcePoint } from "@codecast/shared/contracts";
import { useSyncCollection } from "./useSyncCollection";
import { useIsSyncHost } from "./useSyncRole";
import { type InboxSession, useInboxStore } from "../store/inboxStore";
import { useCollectionRows } from "./useCollectionRows";
import { useCoarseNow } from "./useCoarseNow";
import { useManagedSessions } from "./useSyncManagedSessions";
import { useMigrationBatches, useMigrationCandidates, useMoveRehearsals } from "./useSyncMigrations";
import { deviceDisplayName } from "@codecast/shared/contracts";
import type { Device } from "../lib/deviceRow";
import { useSyncDevices } from "./useSyncDevices";
import { attribute } from "../components/resources/resourceModel";
import { buildOffloadPlan, freshResourceMachine, loadShareOf } from "../lib/resourceOffload";
import { batchAwaitingEcho, effectiveRowStatus, isRowTerminal, type MigrationBatch } from "../lib/migrationPlan";
import type { MachineRole, OffloadPlan, OffloadRun, ResourceMachine, ResourceSession, ResourceSessionState } from "../components/resources/types";

const api = _api as any;

type MachineResourceRow = { _id: string; device_id: string; received_at: number; snapshot: MachineResourceSnapshot; history: ResourcePoint[]; background_sessions?: string[]; session_attendance?: { session_id: string; conversation_id?: string }[] };

const rowSig = (r: MachineResourceRow) => `${r.device_id}|${r.received_at}|${(r.background_sessions ?? []).join(",")}`;

// One subscription per device: a report from any daemon used to change the
// one list answer, re-sending every device's snapshot and history.
const ONE_REPORT = { select: (row: MachineResourceRow | null) => (row ? [row] : []) };

/** Feeder: one device's machine report (MachineResourceFeeders mounts one per
 *  device on the sync host; followers get the rows by replication). */
export function useSyncMachineResource(deviceId?: string, breakAfterMs?: number) {
  return useSyncCollection("machineResources", api.machineResources.getMine,
    deviceId ? { device_id: deviceId } : "skip", { ...ONE_REPORT, breakAfterMs });
}

export function useOffloadReports(deviceId?: string) {
  const reports = useMachineResourceRows();
  const feed = useSyncMachineResource(deviceId, 15_000);
  // The feeder answers one render before syncTable applies it. Wait for its
  // timestamp, but always draw the store's row, including local priority edits.
  const received = (feed.data as MachineResourceRow | null | undefined)?.received_at;
  const pending = !!deviceId && !feed.error && (!feed.ready || (received !== undefined &&
    !reports.some(row => row.device_id === deviceId && row.received_at >= received)));
  return { reports, pending };
}

/** The device ids the feeders follow, as one string: the roster's heartbeats
 *  change its rows every few seconds, its membership rarely. */
export function useMachineResourceDeviceIds(): string[] {
  const host = useIsSyncHost();
  const ids = useInboxStore((s) => (host ? (s.machineRoster as Array<{ device_id: string }>).map((d) => d.device_id).sort().join(",") : ""));
  return useMemo(() => (ids ? ids.split(",") : []), [ids]);
}

export function useMachineResourceRows(): MachineResourceRow[] {
  return useCollectionRows<MachineResourceRow>("machineResources", { sig: rowSig });
}

function roleOf(d: Pick<Device, "is_remote" | "platform">): MachineRole {
  if (!d.is_remote) return "local";
  return /linux/i.test(d.platform) ? "cloud_linux" : "cloud_mac";
}

/** Machines: every registered device, with its report when it has sent one. */
export function joinMachines(devices: Device[], rows: MachineResourceRow[], sessionTitles?: ReadonlyMap<string, string>): ResourceMachine[] {
  const byDevice = new Map(rows.map((r) => [r.device_id, r]));
  return devices.map((d) => {
    const r = byDevice.get(d.device_id);
    return {
      deviceId: d.device_id,
      name: deviceDisplayName(d),
      role: roleOf(d),
      platform: d.platform,
      online: d.online,
      asleep: d.is_remote && !d.online && !!d.cloud_host,
      receivedAt: r?.received_at,
      snapshot: r?.snapshot,
      sessionTitles,
      history: r?.history ?? [],
      backgroundSessions: r?.background_sessions ?? [],
    };
  }).sort((a, b) => Number(b.role === "local") - Number(a.role === "local") || Number(!!b.snapshot) - Number(!!a.snapshot) || a.name.localeCompare(b.name));
}

const WORKING = new Set(["working", "thinking", "compacting", "starting", "resuming"]);
const WAITING = new Set(["permission_blocked", "waiting"]);

export function toResourceSession(m: any, pinned: boolean): ResourceSession {
  const state: ResourceSessionState = m.agent_status === "hibernated" ? "hibernated"
    : m.is_killed || m.agent_status === "stopped" || m.agent_status === "done" ? "dead"
    : WORKING.has(m.agent_status) ? "working"
    : WAITING.has(m.agent_status) ? "needs_input"
    : "idle";
  return {
    sessionId: m.session_id,
    conversationId: m.conversation_id ?? undefined,
    shortId: m.short_id ?? undefined,
    title: m.conversation_title || m.headline || `Session ${String(m.session_id).slice(0, 7)}`,
    projectPath: m.project_path ?? undefined,
    agentType: m.agent_type ?? undefined,
    deviceId: m.owner_device_id ?? undefined,
    state,
    // Activity, not liveness: a heartbeat says the process is up, not that it did anything.
    lastActiveAt: m.conversation_updated_at ?? undefined,
    pinned,
  };
}

/** A batch as a run, with relief measured only from a sample taken after it finished. */
export function batchToRun(b: MigrationBatch, sessionByConversation: Map<string, string>, machines: ResourceMachine[]): OffloadRun {
  const status = (r: MigrationBatch["rows"][number]) => effectiveRowStatus(b, r);
  const terminal = b.rows.length > 0 && b.rows.every((r) => isRowTerminal(status(r)));
  const finishedAt = terminal ? Math.max(...b.rows.map((r) => r.finished_at ?? r.updated_at)) : undefined;
  const source = machines.find((m) => m.deviceId === b.rows[0]?.from_device_id);
  const hist = source?.history ?? [];
  const before = [...hist].reverse().find((p) => p.at <= b.created_at);
  const after = finishedAt !== undefined ? hist.find((p) => p.at > finishedAt) : undefined;
  return {
    batchId: b.batch_id,
    clientBatchId: b.resource_offload?.client_batch_id,
    createdAt: b.created_at,
    waitForTurnMs: b.wait_for_idle_ms,
    finishedAt,
    cancelUnavailable: batchAwaitingEcho(b) ? "Finishing preflight before cancellation is available" : undefined,
    rows: b.rows.map((r) => ({
      sessionId: sessionByConversation.get(r.conversation_id) ?? r.conversation_id,
      destinationId: r.to_device_id,
      status: status(r),
      error: r.error ?? undefined,
      startedAt: r.started_at ?? undefined,
    })),
    measured: before ? { before, after } : undefined,
  };
}

const RUN_WINDOW_MS = 2 * 3600_000;

// Module-level so the slice signature over every session is built once, not
// on each render of the page.
const titleSig = (s: InboxSession) => [
  s.session_id, s.title, s.owner_device_id, s.updated_at, s.status, s.inbox_killed_at, s.inbox_pinned_at, s.inbox_closed_at,
  s.inbox_dismissed_at, s.is_subagent, s.parent_conversation_id, s.workflow_run_id, s.migration_batch_id,
  s.cloud_placement, s.has_pending, s.agent_type, s.project_path, s.worktree_name, s.worktree_branch, s.inbox_stashed_at,
].join("|");
const isPinnedRow = (r: any) => !!r.inbox_pinned_at;
const rowIdSig = (r: any) => r._id;

export function useResourceMonitor(offload?: string) {
  const now = useCoarseNow(15_000);
  const { reports: rows, pending: reportPending } = useOffloadReports(offload);
  // The roster straight off the store, not DeviceBadge's useDevices: the phone's offload screen runs this hook too.
  useSyncDevices();
  const devices = useInboxStore((s) => s.machineRoster) as Device[];
  const loaded = devices.length > 0;
  const { sessions: managed, ready: managedReady, error: managedError } = useManagedSessions();
  const { candidates, error: candidatesError } = useMigrationCandidates();
  const { batches } = useMigrationBatches();
  const { rehearsals } = useMoveRehearsals();
  const pinnedIds = useCollectionRows<any>("sessions", { where: isPinnedRow, sig: rowIdSig });

  const viewer = useInboxStore(s => s.currentUser?._id);
  const sampled = useMemo(() => new Set(rows.flatMap(r => r.snapshot.processes.map(p => p.sessionId))), [rows]);
  const match = useMemo(() => (s: InboxSession) => !!viewer && s.user_id === viewer && sampled.has(s.session_id), [viewer, sampled]);
  const inbox = useCollectionRows<InboxSession>("sessions", { where: match, sig: titleSig });
  const machines = useMemo(() => {
    const titles = new Map<string, string>();
    const byConversation = new Map(candidates?.map(c => [c._id, c.title]));
    for (const row of rows) {
      for (const entry of row.session_attendance ?? []) {
        const title = entry.conversation_id && byConversation.get(entry.conversation_id);
        if (title) titles.set(entry.session_id, title);
      }
    }
    for (const m of managed) if (m.conversation_title) titles.set(m.session_id, m.conversation_title);
    for (const s of inbox) if (s.title) titles.set(s.session_id, s.title);
    return joinMachines(devices, rows, titles);
  }, [devices, rows, candidates, managed, inbox]);
  const sessions = useMemo(() => {
    const pinned = new Set(pinnedIds.map((r) => r._id));
    return managed.filter((m) => !m.is_killed).map((m) => toResourceSession(m, pinned.has(m.conversation_id)));
  }, [managed, pinnedIds]);

  const plans = useMemo(() => {
    // A plan sorts every session on the machine into movable or staying, and
    // the review holds that sorting once opened (holdPlan). The cached fleet
    // can be days old (no surface feeds it while this page is closed), and
    // its live rows then age out of the heartbeat window, so a plan built
    // before the server answers names every running session "Not running".
    if (!candidates || !managedReady) return [];
    const out: OffloadPlan[] = [];
    for (const source of machines) {
      if (source.role !== "local") continue;
      const plan = buildOffloadPlan({ source, machines, sessions, devices: devices as any, candidates, now });
      if (plan) out.push(plan);
    }
    return out;
  }, [machines, sessions, devices, candidates, managedReady, now]);

  const runs = useMemo(() => {
    const byConv = new Map(sessions.filter((s) => s.conversationId).map((s) => [s.conversationId!, s.sessionId]));
    return (batches ?? [])
      // Only moves started here: they carry their intent and never interrupt a turn.
      .filter((b) => !!b.resource_offload)
      .filter((b) => now - b.created_at < RUN_WINDOW_MS || b.rows.some((r) => !isRowTerminal(r.status)))
      .map((b) => batchToRun(b, byConv, machines));
  }, [batches, sessions, machines, now]);

  // The migration roster also includes conversations that must stay here.
  const excluded = useMemo(() => {
    const ids = new Set<string>(pinnedIds.map(r => r._id));
    const excludedSessions = new Set(plans.flatMap(p => p.notOffered.map(n => n.sessionId)));
    for (const m of machines) {
      for (const p of m.snapshot?.processes ?? []) {
        for (const id of p.sharedSessionIds ?? []) excludedSessions.add(id);
      }
    }
    for (const s of sessions) {
      if (s.state === "dead" || s.state === "hibernated") excludedSessions.add(s.sessionId);
      if (s.conversationId && excludedSessions.has(s.sessionId)) ids.add(s.conversationId);
    }
    for (const s of inbox) if (excludedSessions.has(s.session_id)) ids.add(s._id);
    for (const row of rows) for (const a of row.session_attendance ?? []) {
      if (a.conversation_id && excludedSessions.has(a.session_id)) ids.add(a.conversation_id);
    }
    return ids;
  }, [pinnedIds, plans, machines, sessions, inbox, rows]);
  const sampledCandidates = (sourceId: string) => {
    const processes = rows.find(r => r.device_id === sourceId)?.snapshot.processes ?? [];
    return sampledMigrationCandidates(inbox, viewer, sourceId, new Set(processes.flatMap(p => p.sessionId ? [p.sessionId] : [])));
  };
  const loadByConversation = (sourceId: string) => {
    const row = rows.find(r => r.device_id === sourceId);
    const loads = new Map<string, number>();
    const source = machines.find(m => m.deviceId === sourceId);
    if (!row || !source || !freshResourceMachine(source, now) || !row.snapshot.sample.processCount) return loads;
    const ids = new Map(row.session_attendance?.map(a => [a.session_id, a.conversation_id]));
    for (const s of inbox) if (s.owner_device_id === sourceId) ids.set(s.session_id, s._id);
    for (const { sessionId, usage } of attribute(sourceId, row.snapshot)) {
      const id = sessionId && ids.get(sessionId);
      if (!id || excluded.has(id)) continue;
      const share = loadShareOf({ relief: { cpu: usage.cpu, rssHigh: usage.rss } }, row.snapshot.sample);
      if (share > 0) loads.set(id, (loads.get(id) ?? 0) + share);
    }
    return loads;
  };
  const plansPending = reportPending || (!managedError && !candidatesError && (!managedReady || !candidates));
  return { machines, sessions, plansPending, plans, runs, sampledCandidates, excluded, loadByConversation, batches: batches ?? [], rehearsals: rehearsals ?? [], now, ready: loaded || rows.length > 0 };
}

