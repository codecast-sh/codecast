import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation, query } from "./functions";
import { verifyApiToken } from "./apiTokens";
import { resourceSnapshot } from "./machineResourcesSchema";
import { RESOURCE_HISTORY_LIMIT, RESOURCE_PROCESS_LIMIT, WAITING_JOBS_LIMIT, deviceDisplayName, fmtBytes, fmtCpu, isRecordsReservation, isUnattendedConversation, sustainedResourcePressure, type MachineResourceSnapshot, type ResourceIncident, type ResourcePoint } from "@codecast/shared/contracts";
import { emitNotification } from "./notificationRouter";
import { drainStartQueue } from "./lib/startQueue";
import { startWaitingRuns } from "./lib/waitingRuns";
import { priorityRank, rankPriorityId } from "./lib/startQueueRank";
import { groupMemo } from "./lib/priorityGroup";
import type { Doc } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import type { Id } from "./_generated/dataModel";
import { listResourceSnapshots, workQueueOn } from "./lib/startQueue";

/** The first number in a snapshot that is negative or not finite, as `path=value`; the error names it and the device so a refused report says which collector misread, and where. */
function invalidMeasurement(value: unknown, path: string): string | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? null : `${path}=${value}`;
  if (!value || typeof value !== "object") return null;
  for (const [key, child] of Object.entries(value)) {
    const hit = invalidMeasurement(child, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`);
    if (hit) return hit;
  }
  return null;
}

export function validateResourceSnapshot(snapshot: MachineResourceSnapshot, now: number): void {
  if (snapshot.processes.length > RESOURCE_PROCESS_LIMIT || snapshot.groups.length > 6 || snapshot.limitations.length > 12) throw new Error("Resource snapshot exceeds its bounds");
  if (Math.abs(snapshot.sample.at - now) > 300_000) throw new Error("Resource snapshot clock is stale or skewed");
  if (snapshot.deviceId.length > 128 || snapshot.platform.length > 32 || snapshot.limitations.some(s => s.length > 240)) throw new Error("Resource snapshot text exceeds its bounds");
  const jobs = snapshot.waitingJobs ?? [];
  if (jobs.length > WAITING_JOBS_LIMIT || jobs.some(j => j.project.length > 120 || (j.conversationId?.length ?? 0) > 64)) throw new Error("Resource waiting jobs exceed their bounds");
  if (snapshot.processes.some(p => p.name.length > 120 || (p.sessionId?.length ?? 0) > 128 || (p.sharedSessionIds?.length ?? 0) > 32 || p.sharedSessionIds?.some(s => s.length > 128) || (p.localData?.root.length ?? 0) > 240)) throw new Error("Resource process exceeds its bounds");
  const invalid = invalidMeasurement(snapshot, "snapshot");
  if (invalid) throw new Error(`Invalid resource measurement: ${invalid} (device ${snapshot.deviceId}, ${snapshot.platform})`);
  if (snapshot.sample.memoryAvailable > snapshot.sample.memoryTotal || (snapshot.sample.cpuPercent ?? 0) > 100 || snapshot.sample.logicalCpus < 1) throw new Error("Invalid machine totals");
  if (new Set(snapshot.processes.map(p => p.pid)).size !== snapshot.processes.length) throw new Error("Duplicate resource process");
  if (snapshot.sample.processCount === undefined && (snapshot.processes.length || snapshot.groups.length || snapshot.omittedProcessCount)) throw new Error("Unavailable process measurements cannot carry attribution");
}

// The shortest gap between two stored reports from one machine. Each stored
// report rewrites the whole row (snapshot, up to 256 processes, and the
// history), about 65 KB, and Convex keeps every version for its retention
// window: at the daemon's 15 s cadence that was 27% of all bytes the backend
// wrote on 2026-10-22, about 7 GB a day (ct-60898). A minute keeps every reader
// whole: sustainedResourcePressure tolerates 150 s between points and a reading
// goes stale at RESOURCE_STALE_MS (2 minutes).
export const RESOURCE_REPORT_MIN_MS = 60_000;

/** How old a kept process list may be before a report without one shows usage as unknown. */
export const PROCESS_LIST_CARRY_MS = 5 * 60_000;

/**
 * A machine under heavy load misses the daemon's process capture budget on
 * about every other sample (97% CPU on 2026-11-11). Without a list every
 * session's usage reads unknown, which blanks the Resources page and the move
 * review exactly when someone opens them to free the machine. So a report
 * without a list keeps the previous one while it is recent, stamped with when
 * it was captured.
 */
export function withCarriedProcesses(snapshot: MachineResourceSnapshot, previous: MachineResourceSnapshot | undefined): MachineResourceSnapshot {
  if (snapshot.sample.processCount !== undefined || previous?.sample.processCount === undefined) return snapshot;
  const capturedAt = previous.processesAt ?? previous.sample.at;
  if (snapshot.sample.at - capturedAt > PROCESS_LIST_CARRY_MS) return snapshot;
  const seconds = Math.round((snapshot.sample.at - capturedAt) / 1000);
  return {
    ...snapshot,
    sample: { ...snapshot.sample, processCount: previous.sample.processCount },
    processes: previous.processes, groups: previous.groups, omittedProcessCount: previous.omittedProcessCount,
    processesAt: capturedAt,
    limitations: [`Process list is from ${seconds}s before this sample; the latest capture timed out.`, ...snapshot.limitations.filter(l => !l.startsWith("Process capture failed"))].slice(0, 12),
  };
}

/**
 * A process's start time is optional, so an impossible one (not finite,
 * negative, or in the future) is dropped from that process, never a reason to
 * refuse the machine's report. Linux procps can report an etime of about a
 * million years for a process born during the scan, and every daemon released
 * before the collector bounded etime by uptime sent startedAt=-3.8e16 on such a
 * row: the server refused all reports from five Linux hosts for a week
 * (2026-11-27 to 2026-12-04).
 */
export function withoutImpossibleStartTimes(snapshot: MachineResourceSnapshot, now: number): MachineResourceSnapshot {
  const impossible = (at: number | undefined) => at !== undefined && !(Number.isFinite(at) && at >= 0 && at <= now + 300_000);
  if (!snapshot.processes.some(p => impossible(p.startedAt))) return snapshot;
  return { ...snapshot, processes: snapshot.processes.map(p => (impossible(p.startedAt) ? (({ startedAt: _dropped, ...rest }) => rest)(p) : p)) };
}

export async function storeResourceSnapshot(ctx: MutationCtx, userId: Id<"users">, reported: MachineResourceSnapshot, now = Date.now()) {
  const snapshot = withoutImpossibleStartTimes(reported, now);
  validateResourceSnapshot(snapshot, now);
  const device = await ctx.db.query("devices").withIndex("by_user_device", q => q.eq("user_id", userId).eq("device_id", snapshot.deviceId)).unique();
  if (!device) throw new Error("Machine is not registered to this user");
  const existing = await ctx.db.query("machine_resources").withIndex("by_user_device", q => q.eq("user_id", userId).eq("device_id", snapshot.deviceId)).unique();
  const background_sessions = existing?.background_sessions ?? [];
  // A request to park rides every answer, refused reports included, so a
  // machine reporting faster than the floor still hears it on its next one.
  // So does whether it may ask its remotes about push access: a machine kept for its records asks nobody (cli pushCheck.ts).
  const standing = {
    ...(existing?.idle_park_requested_at !== undefined ? { idle_park_requested_at: existing.idle_park_requested_at } : {}),
    ...(isRecordsReservation(device) ? {} : { push_checks: true }),
  };
  if (existing && (snapshot.sample.at <= existing.snapshot.sample.at || now - existing.received_at < RESOURCE_REPORT_MIN_MS)) return { accepted: false, background_sessions, ...standing };
  const history = [...(existing?.history ?? []).filter(p => now - p.at <= 2 * 3600_000), snapshot.sample].slice(-RESOURCE_HISTORY_LIMIT);
  const data = { user_id: userId, device_id: snapshot.deviceId, received_at: now, snapshot: withCarriedProcesses(snapshot, existing?.snapshot), history };
  const incident = device.is_remote ? null : sustainedResourcePressure(history, now);
  const alert = overloadAlertDue(incident, existing?.overload_alert, now);
  const overload_alert = nextOverloadAlert(incident, alert, existing?.overload_alert, now);
  const stamp = overload_alert ? { overload_alert } : {};
  const ranked = await workQueueOnSafe(ctx, userId);
  // A timed-out capture lists no processes; with the queue on, keep the stored attendance its carried list was read with.
  const carried = ranked && data.snapshot !== snapshot && existing?.session_attendance;
  const session_attendance = carried || await sessionAttendance(ctx, userId, snapshot, existing?.session_attendance ?? [], now, ranked);
  if (existing) await ctx.db.patch(existing._id, { ...data, ...stamp, session_attendance });
  else await ctx.db.insert("machine_resources", { ...data, ...stamp, session_attendance });
  if (alert) await notifyOverload(ctx, userId, device, snapshot, alert, now);
  return { accepted: true, background_sessions, ...standing, unattended_sessions: await unattendedSessions(ctx, session_attendance, now), ...(ranked ? await sessionRanks(ctx, data.snapshot, [...session_attendance, ...(existing?.session_attendance ?? [])]) : {}) };
}

/** Whether the work_queue feature is on for the machine's owner; a failed read is off, so a work queue bug never costs a report. */
async function workQueueOnSafe(ctx: MutationCtx, userId: Id<"users">): Promise<boolean> {
  try {
    return await workQueueOn(ctx, userId);
  } catch (err) {
    console.error("work queue flag read failed in a resource report", err);
    return false;
  }
}

/**
 * With the work_queue feature on (the caller's check), `ranks`: each of the
 * owner's sessions live on this machine with a rank (its priority's position,
 * lib/startQueueRank), by conversation id. The daemon serves its typecheck
 * asks in that order (cli checkCapacity ranks.json); with no `ranks` it goes
 * back to oldest first. Live means in the stored snapshot, whose process list
 * a timed-out capture carries over (withCarriedProcesses): that capture sends
 * none, and ranks read from it would come back empty on a loaded machine,
 * exactly when asks queue. Each session's priority comes from this report's
 * attendance, else the last one's. A work queue bug must never cost a machine
 * its report.
 */
async function sessionRanks(ctx: MutationCtx, snapshot: MachineResourceSnapshot, attendance: SessionAttendance[]): Promise<{ ranks?: Record<string, number> }> {
  try {
    const known = new Map<string, SessionAttendance>();
    for (const a of attendance) if (!known.has(a.session_id)) known.set(a.session_id, a);
    const live = new Set(snapshot.processes.flatMap(p => (p.sessionId ? [p.sessionId] : [])));
    const readGroup = groupMemo();
    const ranks: Record<string, number> = {};
    for (const id of live) {
      const a = known.get(id);
      if (!a?.conversation_id || !a.priority_id) continue;
      const rank = await priorityRank(ctx, a.priority_id, readGroup);
      if (rank !== null) ranks[String(a.conversation_id)] = rank;
    }
    return { ranks };
  } catch (err) {
    console.error("work queue ranks failed in a resource report", err);
    return {};
  }
}

/** A person who wrote to a session this recently is watching it, whatever its flags say. */
export const ATTENDED_AFTER_MESSAGE_MS = 30 * 60_000;

/** How long a session's attended/unattended verdict is trusted before its conversation is read again. */
export const ATTENDANCE_REREAD_MS = 10 * 60_000;

type SessionAttendance = NonNullable<Doc<"machine_resources">["session_attendance"]>[number];

/** Most cached verdicts past ATTENDANCE_REREAD_MS one report reads again; the rest wait for later reports, oldest first. */
export const ATTENDANCE_REREADS_PER_REPORT = 3;

/**
 * Each local session's isUnattendedConversation verdict, read from its
 * conversation only when this machine has none younger than
 * ATTENDANCE_REREAD_MS. The conversation row is rewritten with every message
 * and the managed_sessions row with every heartbeat, so every row a report
 * reads is one a live session's own writes can collide with, and a report that
 * loses every retry drops its snapshot. So a known session's conversation is
 * read through the id already cached, never its managed_sessions row, and one
 * report reads at most ATTENDANCE_REREADS_PER_REPORT stale verdicts again,
 * oldest first, keeping the others until a later report. Without the cap every
 * verdict, all stamped by the same report, went stale together, the report
 * that reread them all lost to heartbeats and addMessages, and each report
 * after it tried the same read again (134 dropped in 6h, 2026-12-18). A
 * session with no verdict yet is always read.
 */
async function sessionAttendance(ctx: MutationCtx, userId: Id<"users">, snapshot: MachineResourceSnapshot, known: SessionAttendance[], now: number, ranked: boolean): Promise<SessionAttendance[]> {
  const cached = new Map(known.map(a => [a.session_id, a]));
  const ids = new Set<string>();
  for (const p of snapshot.processes) if (p.sessionId) ids.add(p.sessionId);
  const stale = [...ids].flatMap(id => {
    const hit = cached.get(id);
    return hit && now - hit.at >= ATTENDANCE_REREAD_MS ? [hit] : [];
  });
  const reread = new Set(stale.sort((a, b) => a.at - b.at).slice(0, ATTENDANCE_REREADS_PER_REPORT).map(a => a.session_id));
  const out: SessionAttendance[] = [];
  for (const session_id of ids) {
    const hit = cached.get(session_id);
    if (hit && !reread.has(session_id)) { out.push(hit); continue; }
    const conversation_id = hit?.conversation_id ?? (await ctx.db.query("managed_sessions").withIndex("by_session_id", q => q.eq("session_id", session_id)).first())?.conversation_id;
    const conv = conversation_id ? await ctx.db.get(conversation_id) : null;
    // With the work queue on, its rank's priority is read here too, on the same clock, and only for the owner's own sessions.
    const priority_id = ranked && conv && conv.user_id === userId ? await rankPriorityId(ctx, conv) : undefined;
    out.push({ session_id, ...(conv ? { conversation_id: conv._id } : {}), ...(priority_id ? { priority_id } : {}), unattended: isUnattendedConversation(conv), at: now });
  }
  return out;
}

/**
 * The sessions on this machine nobody is watching (isUnattendedConversation),
 * no person has written to lately, and no message is waiting to reach. The daemon's load governor runs them at
 * background priority while the machine is over its budget, where a busy Mac
 * can leave them without CPU for an hour, so a session a person is talking to
 * never goes there. Sent with accepted reports only; the daemon keeps the last
 * answer between them.
 */
async function unattendedSessions(ctx: MutationCtx, attendance: SessionAttendance[], now: number): Promise<string[]> {
  const out: string[] = [];
  for (const { session_id, conversation_id, unattended } of attendance) {
    if (!unattended || !conversation_id) continue;
    const recent = await ctx.db.query("pending_messages")
      .withIndex("by_conversation_id", q => q.eq("conversation_id", conversation_id))
      .order("desc")
      .take(5);
    // A message still on its way in needs the agent awake to read it: caged at background
    // priority, a resumed session took 21s of CPU in 40 minutes and never took one (jx751p3,
    // 2026-11-08).
    if (recent.some(m => (m.human && now - m._creationTime < ATTENDED_AFTER_MESSAGE_MS) || m.status === "pending" || m.status === "injected")) continue;
    out.push(session_id);
  }
  return out;
}

/** How long a machine must go without any incident before a new one rings again. */
export const OVERLOAD_QUIET_MS = 60 * 60_000;

type OverloadAlert = NonNullable<Doc<"machine_resources">["overload_alert"]>;

/**
 * Whether this sample should announce the incident. An episode is incidents
 * with less than OVERLOAD_QUIET_MS between them, counted from `seen` (the last
 * report that had one). It rings once when it starts, on the sample that
 * confirmed it, and once more if it turns critical. An incident's `since` can
 * not identify it: sustainedResourcePressure reads a 10-minute window, so the
 * `since` of a longer incident moves with every report, and the old same-`since`
 * check rang a machine hovering at the bar every half hour (jb-m2-pro: 91
 * alerts in 3 days, 2026-12-10).
 */
export function overloadAlertDue(incident: ResourceIncident | null, last: OverloadAlert | undefined, now: number): ResourceIncident | null {
  if (!incident) return null;
  if (!last || now - (last.seen ?? last.at) >= OVERLOAD_QUIET_MS) return incident;
  return incident.level === "critical" && last.level !== "critical" ? { ...incident, since: last.since } : null;
}

/** The overload stamp this report stores: the alert it rang, else the episode it continues, with `seen` moved to now. */
export function nextOverloadAlert(incident: ResourceIncident | null, alert: ResourceIncident | null, last: OverloadAlert | undefined, now: number): OverloadAlert | undefined {
  if (alert) return { since: alert.since, level: alert.level, at: now, seen: now };
  if (incident && last) return { ...last, seen: now };
  return undefined;
}

/** The notification's words: what is wrong, how bad, and which sessions are behind it. */
export function overloadMessage(input: {
  machine: string; incident: ResourceIncident; sample: ResourcePoint; now: number;
  top: Array<{ title: string; cpu: number; rss: number }>;
}): { message: string; subtitle: string; body: string } {
  const { machine, incident, sample, now, top } = input;
  const minutes = Math.max(1, Math.round((now - incident.since) / 60_000));
  const used = Math.max(0, sample.memoryTotal - sample.memoryAvailable);
  const vitals = [
    sample.cpuPercent !== undefined ? `CPU ${Math.round(sample.cpuPercent)}%` : undefined,
    `memory ${fmtBytes(used)} of ${fmtBytes(sample.memoryTotal)}`,
    sample.pressure === "elevated" || sample.pressure === "critical" ? `${sample.pressure} pressure` : undefined,
  ].filter(Boolean).join(", ");
  const heaviest = top.map((t) => `${t.title} (${fmtCpu(t.cpu)}, ${fmtBytes(t.rss)})`).join("; ");
  const reason = `${incident.reason} for ${minutes} min`;
  const body = `${vitals.charAt(0).toUpperCase()}${vitals.slice(1)}.${heaviest ? ` Heaviest: ${heaviest}.` : ""}`;
  return {
    message: `${machine} is overloaded. ${reason}. ${body} Open it to move load to the cloud.`,
    subtitle: reason,
    body,
  };
}

/** The three sessions using the machine most, by CPU then memory, from processes each owns alone. */
async function heaviestSessions(ctx: MutationCtx, snapshot: MachineResourceSnapshot) {
  const bySession = new Map<string, { cpu: number; rss: number }>();
  for (const p of snapshot.processes) {
    if (!p.sessionId) continue;
    const u = bySession.get(p.sessionId) ?? { cpu: 0, rss: 0 };
    u.cpu += p.cpu; u.rss += p.rss;
    bySession.set(p.sessionId, u);
  }
  const ranked = [...bySession].sort((a, b) => b[1].cpu - a[1].cpu || b[1].rss - a[1].rss).slice(0, 3);
  return Promise.all(ranked.map(async ([sessionId, u]) => {
    const managed = await ctx.db.query("managed_sessions").withIndex("by_session_id", q => q.eq("session_id", sessionId)).first();
    const conv = managed?.conversation_id ? await ctx.db.get(managed.conversation_id) : null;
    return { title: conv?.title?.trim() || `Session ${sessionId.slice(0, 7)}`, ...u };
  }));
}

async function notifyOverload(ctx: MutationCtx, userId: Id<"users">, device: Doc<"devices">, snapshot: MachineResourceSnapshot, incident: ResourceIncident, now: number) {
  const machine = deviceDisplayName(device);
  const words = overloadMessage({ machine, incident, sample: snapshot.sample, now, top: await heaviestSessions(ctx, snapshot) });
  await emitNotification(ctx, {
    event_type: "machine_overloaded",
    entity_type: "machine",
    entity_id: device.device_id,
    direct_recipient_id: userId,
    actor_name: machine,
    message: words.message,
    push_subtitle: words.subtitle,
    push_body: words.body,
  });
}

export const report = mutation({
  args: { api_token: v.string(), snapshot: resourceSnapshot },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Authentication required");
    const token = await ctx.db.get(auth.tokenId);
    if (token?.device_id && token.device_id !== args.snapshot.deviceId) throw new Error("The reporting token belongs to another machine");
    const stored = await storeResourceSnapshot(ctx, auth.userId, args.snapshot);
    // A fresh reading may give a machine room: start what the work queue now admits.
    if (stored.accepted) {
      // A work queue bug must never cost a machine its report.
      try {
        await drainStartQueue(ctx, auth.userId);
      } catch (err) {
        console.error("work queue drain failed after a resource report", err);
      }
      try {
        await startWaitingRuns(ctx, auth.userId);
      } catch (err) {
        console.error("starting waiting runs failed after a resource report", err);
      }
    }
    return stored;
  },
});

/** Most sessions a machine holds at background priority; the oldest request drops off past it. */
const MAX_BACKGROUND_SESSIONS = 64;

/** Puts a session's processes on one of your machines at background priority, or back. The daemon applies it on its next report. */
export const setSessionBackground = mutation({
  args: { device_id: v.string(), session_id: v.string(), background: v.boolean() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Authentication required");
    const row = await ctx.db.query("machine_resources").withIndex("by_user_device", q => q.eq("user_id", userId).eq("device_id", args.device_id)).unique();
    if (!row) throw new Error("That machine has not reported its resources");
    const rest = (row.background_sessions ?? []).filter(id => id !== args.session_id);
    const next = args.background ? [...rest, args.session_id].slice(-MAX_BACKGROUND_SESSIONS) : rest;
    await ctx.db.patch(row._id, { background_sessions: next });
    return { background_sessions: next };
  },
});

/**
 * "Park idle sessions" on a machine's overload alert. Stamps the machine; its
 * daemon reads the stamp in its next report answer (within a minute) and parks
 * every session whose transcript has been silent past its strain bar (3h) and
 * that holds no live work, by the same gates its own parking uses. A parked
 * session resumes when someone opens it and sends a message.
 */
export const requestIdlePark = mutation({
  args: { device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Authentication required");
    const row = await ctx.db.query("machine_resources").withIndex("by_user_device", q => q.eq("user_id", userId).eq("device_id", args.device_id)).unique();
    if (!row) throw new Error("That machine has not reported its resources");
    const at = Date.now();
    await ctx.db.patch(row._id, { idle_park_requested_at: at });
    return { requested_at: at };
  },
});

export const listMine = query({
  args: {},
  handler: async ctx => {
    const userId = await getAuthUserId(ctx);
    return userId ? listResourceSnapshots(ctx, userId) : [];
  },
});

// One device's report. The live feed subscribes per device: a report from any
// daemon changed listMine's whole answer, so every report re-sent every
// device's snapshot and history (567 KB for twelve devices, several times a
// minute). Scoped to the caller by the index.
export const getMine = query({
  args: { device_id: v.string() },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    return await ctx.db.query("machine_resources").withIndex("by_user_device", q => q.eq("user_id", userId).eq("device_id", args.device_id)).first();
  },
});
