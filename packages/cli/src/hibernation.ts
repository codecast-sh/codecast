// Which live sessions the daemon parks to keep the fleet under its cap.
//
// Hibernation is the reaper's teardown applied for a different reason. The
// reaper retires a terminal nobody is coming back to: five hours of transcript
// silence, an idle pane, a finished turn, and the conversation already out of
// the inbox. Hibernation touches sessions that are perfectly healthy and only
// asks whether the machine can afford to keep them warm. So it needs its own
// verdict, and this module is that verdict and nothing else: no filesystem, no
// tmux, no daemon import, so the test for it never loads daemon.ts.
//
// The expensive per-session gates (a pending question, the conversation
// lifecycle, process ownership) stay in the daemon, applied only to the handful
// this module picks. Everything cheap enough to hold in memory lives here.

import { IDLE_PARK_REQUEST_FRESH_MS, MID_TURN_AGENT_STATUSES, isLoopFresh, type AgentStatus } from "@codecast/shared/contracts";
import type { ConversationLifecycle } from "./syncService.js";
import { descendantRows, type ProcRow } from "./processTable.js";

// Absent config = hibernation does nothing. 0 means "no cap" for the fleet size
// and "no idle bar" for the age, so a daemon nobody configured never parks a
// session by surprise.
//
// The knobs ship off and a person turns them on in config.json (see
// config/types.ts). The web app reads a parked session as parked: its composer
// and row say "hibernated, resumes on send", and the sessions page files it
// under Hibernated.
//
// The fleet plan proposes 60 live sessions and two hours of awake idle as the
// defaults. On a fleet of about 200 that parks roughly 140 sessions over the
// first few hours. The founder's decision on shipping it on
// (cast decide k97v0wxs85cg7z6gq5s7g2p3ks8drt7t) was answered with a question,
// not a default; do not raise these numbers until it is settled.
export const DEFAULT_MAX_LIVE_SESSIONS = 0;
export const DEFAULT_HIBERNATE_IDLE_MS = 0;

// A machine under strain parks idle sessions without anyone turning the knobs
// above on: memory pressure the kernel calls elevated or critical, or a laptop
// running on its battery. Every resident agent costs such a machine memory it
// is swapping for and wakeups it pays for in charge, and a parked session
// costs nothing until someone opens it (ct-107595: one Mac held 26 Claude
// panes silent for days, in 40 GB of swap, its battery flat in two hours).
//
// The bar is three hours since the transcript's last real message. Three times
// the prompt cache's hour, so a session in a normal working rhythm (an hour or
// two between turns, a meeting, lunch) keeps its pane, and the ones that cost
// the most, silent for days, go on the first passes. A resume after three
// hours pays the cold cache it would have paid anyway.
//
// The clock is the transcript, not the awake idle clock the bar above reads.
// That clock pauses on any tick at 2% CPU or more (nextAwakeIdleMs), so an
// agent that spins while it waits never banks a minute of idle there: exactly
// the session strain parking exists for. What keeps a session with live work
// alive is every gate the park applies, unchanged.
export const STRAIN_HIBERNATE_IDLE_MS = 3 * 3600_000;

// A session the Claude SDK backend hosts (`cast _claude-sdk-host`) is parked
// once its transcript has been silent this long, with every knob above off and
// the machine at ease. Such a session has no terminal anyone can have open, and
// nothing else ever stops its host: each one finished keeps its claude, its MCP
// servers and the host resident for good (ct-114263: 128 of them, 22 GB, on one
// Mac). A resume costs a new host and claude, a few seconds, and replays the
// transcript the session already wrote. A person's next message, a trigger's or
// another session's all resume it, as they resume a parked pane.
export const DEFAULT_SDK_IDLE_PARK_MS = 15 * 60_000;

// A strain reading older than this says nothing about the machine now: the
// resource tick that took it has stopped, so strain parking stops with it.
export const MACHINE_STRAIN_FRESH_MS = 10 * 60_000;

export type MachineStrain = {
  pressure: "normal" | "elevated" | "critical" | "unknown";
  /** True on battery, false on mains, null when the machine cannot say. */
  onBattery: boolean | null;
  at: number;
};

/** Why the machine is under strain, or null when it is not or the reading is stale. */
export function machineStrainReason(strain: MachineStrain | null | undefined, now: number): "memory-pressure" | "battery" | null {
  if (!strain || !(now - strain.at < MACHINE_STRAIN_FRESH_MS)) return null;
  if (strain.pressure === "elevated" || strain.pressure === "critical") return "memory-pressure";
  return strain.onBattery === true ? "battery" : null;
}

// The reaper's gentle drain, for the same reason: the first kills of any pass
// stay small enough to read in reaper.log, and each pick costs a lifecycle
// query, so this also bounds the pass's fan-out to Convex.
export const HIBERNATE_MAX_PER_PASS = 5;

// A session resumed this recently is one somebody just asked for. Parking it
// would undo a resume that is still settling, and the resume itself may not have
// produced any activity yet.
export const HIBERNATE_RESUME_GRACE_MS = 10 * 60 * 1000;

// A subagent runs as a child process inside its parent's pane tree, and the
// teardown takes that tree down, so the parent outlives the child. Ten minutes
// of silence in the child's transcript covers a child between two tool calls;
// past that a finished child stops protecting its parent. A child still inside
// its turn is caught elsewhere: the parent's turn is not over (status-working),
// a background agent stays open until its notification, and a child process
// fails the park's process checks (hibernationChildHistoryIsClear, which also
// reads this window from the subagent transcripts on disk).
export const HIBERNATE_SUBAGENT_QUIET_MS = 10 * 60 * 1000;

/**
 * Whether a subagent of the session wrote within the quiet window. Infinity
 * (the daemon never saw one write) is quiet. NaN (the daemon lost track of
 * subagent writes) counts as active: every caller kills the whole process
 * tree, so not knowing is not quiet.
 */
export function subagentRecentlyActive(agoMs: number): boolean {
  return !(agoMs >= HIBERNATE_SUBAGENT_QUIET_MS);
}

// How long a session the daemon's gates refused stays out of the picks. The
// picks are the longest idle first and the order is deterministic, so without
// this the same refused sessions head every pass: on 2026-09-21 the five
// longest idle were refused by durable gates (a transcript that once started
// background work, subagent history, a borrowed process) and ten passes in a
// row parked nothing while 24 to 36 parkable sessions waited behind them. An
// hour lets a transient refusal (a message in flight) be retried soon enough,
// and costs a durable one five gate checks a day instead of one every pass.
export const HIBERNATE_REFUSAL_BACKOFF_MS = 60 * 60 * 1000;

export type HibernationCandidate = {
  sessionId: string;
  /** The tmux session holding the pane. */
  tmux: string;
  conversationId?: string;
  /** Last status the daemon sent for this session. */
  status?: AgentStatus;
  /** Idle time that excludes machine sleep (getSessionAwakeIdleMs). */
  awakeIdleMs: number;
  /**
   * Since the transcript's last real message, read only while the strain bar
   * is on. Absent or NaN is unknown, which never clears the bar.
   */
  transcriptIdleMs?: number;
  /** How long the session has held its current status. Breaks idle ties. */
  statusDwellMs: number;
  /** tmux clients attached to this session — a human is watching. */
  attachedClients: number;
  /** Another session's pane is the same tmux: a parent and its subagent. */
  sharedPane: boolean;
  /**
   * Since a subagent of this session last wrote to its own transcript.
   * Infinity when this session has no subagent the daemon has ever seen run.
   */
  subagentActiveAgoMs: number;
  /** Since the last resume of this session. Infinity when it never resumed. */
  resumedAgoMs: number;
  /** Undelivered or in-flight messages for the conversation. */
  messagesInFlight: boolean;
};

export type HibernationPolicy = {
  /** Live sessions allowed before the cap starts parking. 0 = no cap. */
  maxLive: number;
  /** Awake idle age that parks a session on its own. 0 = no idle bar. */
  idleMs: number;
  maxPerPass: number;
  /**
   * Transcript idle that parks a session while the machine is under strain
   * (STRAIN_HIBERNATE_IDLE_MS). 0 or absent = off, the normal state.
   */
  strainIdleMs?: number;
  /** Why the strain bar is on, for the pass line. */
  strainReason?: string;
  /**
   * Transcript idle that parks a session an SDK host runs, whatever the
   * machine's state (DEFAULT_SDK_IDLE_PARK_MS). 0 or absent = off.
   */
  sdkIdleMs?: number;
  /**
   * Report what this policy WOULD park and park nothing. The way to turn
   * hibernation on: run the real knobs against the real fleet, read the pass
   * line for a day, then clear the flag.
   */
  dryRun?: boolean;
};

/** The knobs a person may set in config.json (config/types.ts). */
export type HibernationKnobs = {
  max_live_sessions?: number;
  hibernate_idle_ms?: number;
  hibernate_dry_run?: boolean;
  hibernate_strain_idle_ms?: number;
  hibernate_sdk_idle_ms?: number;
};

/**
 * The policy a pass runs under: the person's knobs, plus the strain bar while
 * the machine is under strain (machineStrainReason). A strain bar of 0 in the
 * config turns strain parking off.
 */
export function hibernationPolicyFor(knobs: HibernationKnobs | null | undefined, strain: MachineStrain | null | undefined, now: number): HibernationPolicy {
  const strainReason = machineStrainReason(strain, now);
  const strainIdleMs = knobs?.hibernate_strain_idle_ms ?? STRAIN_HIBERNATE_IDLE_MS;
  return {
    maxLive: knobs?.max_live_sessions ?? DEFAULT_MAX_LIVE_SESSIONS,
    idleMs: knobs?.hibernate_idle_ms ?? DEFAULT_HIBERNATE_IDLE_MS,
    maxPerPass: HIBERNATE_MAX_PER_PASS,
    dryRun: knobs?.hibernate_dry_run === true,
    sdkIdleMs: knobs?.hibernate_sdk_idle_ms ?? DEFAULT_SDK_IDLE_PARK_MS,
    ...(strainReason && strainIdleMs > 0 ? { strainIdleMs, strainReason } : {}),
  };
}

/** Where a pass finds its candidates and how it parks one: tmux panes, or the hosts the Claude SDK backend runs. */
export type HibernationSource<Io> = {
  /** Independent SDK hosts may check work in parallel. Pane parks stay serial. */
  concurrency?: number;
  /** The pass line's name in reaper.log. */
  name: string;
  /** Null when the source cannot answer (tmux unreachable): no facts, so nothing is parked. */
  collect(io: Io): Promise<HibernationCandidate[] | null>;
  /** Park one: null when parked, else the refusal. */
  park(cand: HibernationCandidate, io: Io): Promise<string | null>;
  /** What a dry run reports for one: null when it would be parked. */
  preview(cand: HibernationCandidate, io: Io): Promise<string | null>;
};

/**
 * The policy the pass parks SDK-hosted sessions under: the same policy, with
 * its transcript bar the shorter of the SDK bar and the strain bar (whichever
 * is on). Null when nothing would park one.
 */
export function sdkHibernationPolicy(policy: HibernationPolicy): HibernationPolicy | null {
  const bars = [policy.sdkIdleMs ?? 0, policy.strainIdleMs ?? 0].filter((ms) => ms > 0);
  if (policy.maxLive <= 0 && policy.idleMs <= 0 && bars.length === 0) return null;
  const sdkBarRules = (policy.sdkIdleMs ?? 0) > 0 && (policy.sdkIdleMs ?? 0) <= (policy.strainIdleMs || Infinity);
  return {
    ...policy,
    // SDK hosts accumulate much faster than terminal panes. The daemon
    // limits concurrent checks. Keep explicit park requests on their own
    // smaller budget because they already repeat the pass.
    maxPerPass: sdkBarRules && policy.strainReason !== "requested" ? 32 : policy.maxPerPass,
    strainIdleMs: bars.length ? Math.min(...bars) : 0,
    strainReason: sdkBarRules ? "sdk-idle" : policy.strainReason,
  };
}

/** The bar a person's "Park idle sessions" parks at: the strain bar, or its default when strain parking is off. */
export function requestedParkIdleMs(knobs: HibernationKnobs | null | undefined): number {
  return knobs?.hibernate_strain_idle_ms || STRAIN_HIBERNATE_IDLE_MS;
}

/** The statuses a session may be parked in: its turn is over, declared or not, and nothing runs behind it. */
export const PARKABLE_AGENT_STATUSES: ReadonlySet<string> = new Set(["idle", "dormant", "done"]);

/**
 * Why this session must stay live, or null when it may be parked. One stable
 * string per rule, in the reaper's vocabulary, so summarizeReapSkips can bucket
 * them into the pass line.
 */
export function hibernationBlockReason(c: HibernationCandidate): string | null {
  // Mid-turn work: parking it would kill the turn, not park it. The shared set
  // rather than a second copy of the list, so a status added there is blocked
  // here on the same day. It carries "permission_blocked" for a reason that
  // matters most to hibernation: that turn is not over, it is stopped on a
  // prompt, and the human's answer would arrive at a pane that no longer runs.
  if (MID_TURN_AGENT_STATUSES.has(c.status ?? "")) return "status-working";
  // A resume in progress has no pane worth killing yet and would just retry.
  if (c.status === "resuming" || c.status === "starting") return "status-resuming";
  // "waiting" is the daemon's verdict that the harness holds live background
  // work inside this pane's process tree: a run_in_background command, a
  // Monitor, a workflow that will re-invoke the agent. The teardown kills the
  // whole tree, so parking one of these kills the very process the session is
  // waiting on, and no completion, notification or wake ever arrives.
  if (c.status === "waiting") return "open-background-work";
  // A human has the pane open in a terminal.
  if (!PARKABLE_AGENT_STATUSES.has(c.status ?? "")) return "status-unknown";
  if (!Number.isInteger(c.attachedClients) || c.attachedClients < 0) return "attachment-unknown";
  if (c.attachedClients > 0) return "attached";
  // The pane belongs to another session too (a parent running its subagent
  // inside its own process): killing it takes down a session we did not pick.
  if (c.sharedPane !== false) return "shared-pane";
  // A subagent of this session wrote within the quiet window. It has no pane
  // of its own: it runs as a child process inside this pane's tree, so the
  // teardown would kill it mid-turn and nothing would ever report its result.
  if (subagentRecentlyActive(c.subagentActiveAgoMs)) return "live-subagents";
  if (Number.isNaN(c.resumedAgoMs)) return "resume-unknown";
  if (c.resumedAgoMs < HIBERNATE_RESUME_GRACE_MS) return "recently-resumed";
  // Work is on its way to this session; parking it would trade the pane for a
  // resume on the very next delivery.
  if (c.messagesInFlight !== false) return "in-flight-messages";
  return null;
}

/** The pass line's skip for a session still backing off from a refusal. */
export function refusedRecentlySkip(reason: string): string {
  return `refused-recently(${reason})`;
}

/**
 * Pick the sessions to park this pass.
 *
 * Three independent reasons to park, all bounded by maxPerPass: the fleet is
 * over its cap (park the longest idle down toward the cap), a session has
 * been awake and idle past the bar (park it whatever the fleet size), and the
 * machine is under strain with the session's transcript silent past the
 * strain bar. Ordering
 * is longest awake idle first, then longest time in its current status, then
 * session id, so a shuffled input always yields the same picks.
 *
 * A blocked session still COUNTS toward the fleet size — it is live, it costs
 * the machine the same — but it can never be picked to satisfy the overage. A
 * fleet where every candidate is blocked therefore parks nothing.
 */
export function selectHibernationCandidates(
  candidates: HibernationCandidate[],
  policy: HibernationPolicy,
  /** Session id to the reason the daemon's gates refused it within the backoff. */
  refusedRecently: ReadonlyMap<string, string> = new Map(),
): { picked: HibernationCandidate[]; skips: string[] } {
  const skips: string[] = [];
  const eligible: HibernationCandidate[] = [];
  for (const c of candidates) {
    const reason = hibernationBlockReason(c);
    if (reason) skips.push(reason);
    // Refused by the daemon's gates within HIBERNATE_REFUSAL_BACKOFF_MS: it
    // still counts toward the fleet size, but it yields its pick to the next
    // longest idle session so one stubborn head cannot starve the pass. The
    // skip names the refusal, so the pass line says why it stays awake.
    else if (refusedRecently.has(c.sessionId)) skips.push(refusedRecentlySkip(refusedRecently.get(c.sessionId)!));
    else eligible.push(c);
  }

  // Under strain the transcript clock ranks too, so the session silent for
  // days goes before one that crossed the bar this pass.
  const strainBar = policy.strainIdleMs ?? 0;
  const idleKey = (c: HibernationCandidate) =>
    strainBar > 0 && Number.isFinite(c.transcriptIdleMs) ? Math.max(c.awakeIdleMs, c.transcriptIdleMs!) : c.awakeIdleMs;
  eligible.sort((a, b) =>
    idleKey(b) - idleKey(a) ||
    b.statusDwellMs - a.statusDwellMs ||
    (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0)
  );

  const over = policy.maxLive > 0 ? Math.max(0, candidates.length - policy.maxLive) : 0;
  const picked: HibernationCandidate[] = [];
  for (let i = 0; i < eligible.length; i++) {
    const c = eligible[i];
    const pastBar = (policy.idleMs > 0 && c.awakeIdleMs >= policy.idleMs) ||
      (strainBar > 0 && (c.transcriptIdleMs ?? NaN) >= strainBar);
    if (i >= over && !pastBar) continue;
    if (picked.length >= policy.maxPerPass) { skips.push("pass-cap"); continue; }
    picked.push(c);
  }
  return { picked, skips };
}

/**
 * The processes under the agent that are NOT the agent's own: work a park
 * would kill. Empty means the agent may be parked with its tree.
 *
 * The agent's own processes are the ones in its process group. Claude Code
 * starts its stdio MCP servers, plugin LSP servers and `caffeinate` inside its
 * own group, so they end with it and start again on resume. It starts every
 * Bash tool command, foreground or background, detached into a session of its
 * own, and a process outside a session can never join a group inside it. So
 * nothing a Bash command starts, a dev server or a background shell included,
 * can pass as the agent's own, while the agent's servers never block a park.
 *
 * One process group outside the agent's is still the agent's own: the git
 * fsmonitor daemon Claude Code starts for its repository (gitFsmonitorGroup).
 *
 * Fails closed: a row without a group, from a table read without one, is work.
 */
export function agentForeignDescendants(procs: ProcRow[], agentPid: number): ProcRow[] {
  const group = procs.find(p => p.pid === agentPid)?.pgid;
  const fsmonitor = gitFsmonitorGroup(procs, agentPid);
  return descendantRows(procs, agentPid).filter(p => (group === undefined || p.pgid !== group) && !fsmonitor.has(p.pid));
}

/** The stdin watcher Claude Code wraps its git fsmonitor daemon in: it runs
 *  the daemon ("$@") and kills its own group when the agent's stdin closes. */
const FSMONITOR_WRAPPER = `/bin/sh -c exec 3<&0; "$@" & watcher=$!; (read -r _ <&3; kill 0) & stopper=$!; wait $watcher; kill $stopper sh `;

/**
 * The pids of Claude Code's own git fsmonitor daemon under the agent, when
 * its group has exactly the shape Claude Code starts: a wrapper shell, a
 * direct child of the agent leading its own group, running
 * `<git> ... fsmonitor--daemon run`; under it only that daemon and the
 * wrapper's forked stopper subshell (the same command line). It lives as long
 * as the session, ends when the agent's stdin closes, and starts again on
 * resume, so a park may kill it. Anything else in or under that group, or a
 * daemon a Bash command started, keeps the whole group foreign.
 */
function gitFsmonitorGroup(procs: ProcRow[], agentPid: number): Set<number> {
  const owned = new Set<number>();
  for (const wrapper of procs) {
    if (wrapper.ppid !== agentPid || wrapper.pgid !== wrapper.pid || !wrapper.command.startsWith(FSMONITOR_WRAPPER)) continue;
    const daemon = wrapper.command.slice(FSMONITOR_WRAPPER.length);
    if (!/^\S*\bgit\s.*\sfsmonitor--daemon run$/.test(daemon)) continue;
    const members = descendantRows(procs, wrapper.pid);
    const shaped = members.every(p =>
      p.ppid === wrapper.pid && p.pgid === wrapper.pid && (p.command === daemon || p.command === wrapper.command));
    if (!shaped || members.filter(p => p.command === daemon).length !== 1) continue;
    owned.add(wrapper.pid);
    for (const p of members) owned.add(p.pid);
  }
  return owned;
}

/**
 * What the park's kill would stop beyond the pane shell, the agent and the
 * agent's own processes. The kill reaps by more than parentage (reapTargets:
 * a group whose leader is in the tree, recorded lineage, the pane's
 * terminal), so a dev server whose launching shell exited, now under pid 1,
 * is in the kill set while no longer under the agent. Judging only the
 * agent's tree would park it and kill it. A target counts as allowed only
 * when this table shows the same process (pid, start and group) in the
 * allowed set; anything it cannot match is beyond.
 *
 * A session on a tmux server of its own also takes that server's helpers: a
 * plugin's `run-shell` (resurrect, continuum, activity watchers) runs in the
 * server's own group as a child of the server, under no pane. Those belong to
 * the server, which the park stops anyway. Anything under a pane is not one.
 */
export function parkTargetsBeyondAgent(
  targets: ProcRow[],
  procs: ProcRow[],
  scope: { panePid: number; agentPid: number; server?: { pid: number; panes: number[] } },
): ProcRow[] {
  const { panePid, agentPid, server } = scope;
  const foreign = new Set(agentForeignDescendants(procs, agentPid).map(p => p.pid));
  const allowed = new Map<number, ProcRow>();
  for (const p of procs) {
    if (p.pid === panePid || p.pid === agentPid) allowed.set(p.pid, p);
  }
  for (const p of descendantRows(procs, agentPid)) if (!foreign.has(p.pid)) allowed.set(p.pid, p);
  const serverGroup = server && procs.find(p => p.pid === server.pid)?.pgid;
  if (server && serverGroup !== undefined) {
    const underPanes = new Set(server.panes.flatMap(pane => [pane, ...descendantRows(procs, pane).map(p => p.pid)]));
    for (const p of procs) if (p.pgid === serverGroup && !underPanes.has(p.pid)) allowed.set(p.pid, p);
  }
  return targets.filter(t => {
    const known = allowed.get(t.pid);
    return !known || !t.startedAt || known.startedAt !== t.startedAt || known.pgid !== t.pgid;
  });
}

// Collapse a skip reason into a stable bucket for the per-pass summary — the raw
// reasons embed the exact idle age ("active-37min"), which would give every pane
// its own tally line.
export function reapSkipBucket(reason: string): string {
  return reason.startsWith("active-") ? "active" : reason;
}

// "pane=busy×3, no-transcript×8" — commonest first, so the reason the reaper is
// doing nothing is the first thing on the line.
export function summarizeReapSkips(reasons: string[]): string {
  if (reasons.length === 0) return "none";
  const counts = new Map<string, number>();
  for (const r of reasons) {
    const bucket = reapSkipBucket(r);
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([bucket, n]) => `${bucket}×${n}`)
    .join(", ");
}


// When and why the gates last refused each session, so the next passes offer
// their picks to someone else (HIBERNATE_REFUSAL_BACKOFF_MS) and the pass line
// can say why those sessions stay awake. Memory only: a restart costs one pass
// of repeated refusals, which is what every pass cost before.
export const hibernationRefusals = new Map<string, { at: number; reason: string }>();

/** Session id to refusal reason for every refusal still inside the backoff. */
export function liveHibernationRefusals(now: number): Map<string, string> {
  const live = new Map<string, string>();
  for (const [sessionId, refusal] of hibernationRefusals) {
    if (now - refusal.at >= HIBERNATE_REFUSAL_BACKOFF_MS) hibernationRefusals.delete(sessionId);
    else live.set(sessionId, refusal.reason);
  }
  return live;
}


/** Test seam: forget every recorded refusal. */
export function resetHibernationRefusalsForTests(): void {
  hibernationRefusals.clear();
}


// One pass at a time. The maintenance tick and a person's request to park
// both run passes, and two passes picking the same session at once would see
// each other's reservation as a message in flight and back the session off
// for an hour.
let hibernationQueue: Promise<unknown> = Promise.resolve();
export function serialHibernation<T>(run: () => Promise<T>): Promise<T> {
  const next = hibernationQueue.then(run, run);
  hibernationQueue = next.catch(() => {});
  return next;
}


// A request to park older than IDLE_PARK_REQUEST_FRESH_MS (shared with the
// button) is history: the overload it answered is over or has rung again.
// Passes one request may run back to back, each bounded by
// HIBERNATE_MAX_PER_PASS: up to fifty sessions, the size of a loaded laptop.
export const IDLE_PARK_REQUEST_MAX_PASSES = 10;
let lastIdleParkRequestAt = 0;

/**
 * Run one park request's passes (runPass parks under the requested bar) until
 * one parks nothing. Each request runs once: null when it is one already
 * handled or too old to act on, else the number parked.
 */
export async function parkOnRequest(requestedAt: number, now: number, runPass: () => Promise<number>): Promise<number | null> {
  if (!(requestedAt > lastIdleParkRequestAt)) return null;
  lastIdleParkRequestAt = requestedAt;
  if (now - requestedAt > IDLE_PARK_REQUEST_FRESH_MS) return null;
  let parked = 0;
  for (let pass = 0; pass < IDLE_PARK_REQUEST_MAX_PASSES; pass++) {
    const n = await runPass();
    parked += n;
    if (n === 0) break;
  }
  return parked;
}

/** Test seam: forget which park request was handled last. */
export function resetIdleParkRequestForTests(): void {
  lastIdleParkRequestAt = 0;
}

/** The log line for a change in the machine's strain, under strain bar `bar` (0: strain parking off). */
export function strainChangeLine(strained: string | null, bar: number): string {
  return strained && bar > 0
    ? `[HIBERNATE] machine under strain (${strained}): parking sessions silent for ${(bar / 3600_000).toFixed(1)}h or more`
    : `[HIBERNATE] machine strain ${strained ? `(${strained}) ignored: hibernate_strain_idle_ms is 0` : "cleared: strain parking off"}`;
}

// ─── The gates every park applies ───────────────────────────────────────────
// Why a session must not be parked: the gates every hibernation park applies,
// a pane's and an SDK host's alike, past the pure policy (hibernationBlockReason).
// Each reads only the candidate and the facts its io answers, so the pass, `cast
// hibernate` and the tests all judge through the one function.


/** The facts the gates read. The daemon's HibernationPassIo extends it. */
export type HibernationGateIo = {
  /** A host can take ownership of an exact, confirmed one-shot timer. */
  acceptLoop?(loop: import("@codecast/shared/contracts").LoopState): boolean;
  askSidecarMtimeMs(sessionId: string): Promise<number | null>;
  transcriptLastRealMs(sessionId: string): Promise<number | null>;
  lifecycle(conversationId: string, sessionId: string): Promise<ConversationLifecycle | null>;
  /** False when the session runs inside another session's process tree. */
  canReapPidTree(sessionId: string): boolean | Promise<boolean>;
  /** True when work is reaching this session right now. Read again at the kill. */
  deliveryActive(sessionId: string, conversationId: string | undefined): boolean;
  now(): number;
};

/**
 * Whether an AskUserQuestion is still waiting on the user, judged by ORDERING
 * rather than existence.
 *
 * The sidecar is written when the question is asked and is NEVER deleted —
 * readAskUserQuestionInput copes via a 5-minute mtime window, and this machine
 * has 123 of them going back to June. So "a sidecar exists" is nearly meaningless
 * (it blocked 5 of 23 stuck panes here, 3 of whose questions were answered weeks
 * ago) and gets monotonically worse as sessions accumulate one each — it would
 * quietly retire this escape hatch altogether.
 *
 * Ordering is the honest signal: answering a question flushes the buffered turn
 * AND appends the user's answer, so the transcript gains a message NEWER than the
 * sidecar. A sidecar newer than the last real message therefore means the
 * question was asked and nothing has happened since — still pending. On the same
 * 23 panes this correctly protects exactly 2, both genuinely abandoned mid-question.
 *
 * KNOWN INERT SHAPES — strictly better than the pane regex alone, but not total:
 *   - a stale sidecar from an ANSWERED earlier question masks a LATER pending one
 *     whose own write never happened: codecast-status.sh skips the write when the
 *     tool_input carries an empty `questions` array (statusHook.ts), and the hook
 *     can also lose it to its own timeout. The mask reads as "pending" — the SAFE
 *     direction (we decline to reap), so it costs a leaked pane, not a killed
 *     question.
 *   - a session running WITHOUT the codecast status hook writes no sidecar at all,
 *     so it has no protection here beyond the pane classifier.
 * Closing either needs a signal the agent emits unconditionally while blocked;
 * the sidecar is the best one that exists today.
 */
export function askUserQuestionStillPending(
  sidecarMtimeMs: number | null,
  lastRealTimestampMs: number | null,
): boolean {
  if (sidecarMtimeMs === null) return false;
  if (lastRealTimestampMs === null) return true; // can't order them → assume pending
  return sidecarMtimeMs > lastRealTimestampMs;
}

/**
 * Why this session must keep its pane, or null when it may be parked. The pure
 * rules first (hibernationBlockReason, free), then the gates that cost a stat,
 * a transcript tail, an index lookup or a Convex round trip.
 *
 * One function for both callers on purpose. `cast hibernate` is an explicit
 * human gesture, which excuses the SIZE of the fleet as a reason to park — it
 * never excuses parking a session that is mid-turn, watched by a human, holding
 * a live subagent, or borrowing a parent's process, because those kill work the
 * person asking did not mean to kill.
 */
export async function hibernationRefusalReason(cand: HibernationCandidate, io: HibernationGateIo): Promise<string | null> {
  const blocked = hibernationBlockReason(cand);
  if (blocked) return blocked;

  const sidecarMtimeMs = await io.askSidecarMtimeMs(cand.sessionId);
  if (sidecarMtimeMs !== null) {
    const lastRealMs = await io.transcriptLastRealMs(cand.sessionId);
    if (askUserQuestionStillPending(sidecarMtimeMs, lastRealMs)) return "pending-question";
  }
  if (!cand.conversationId) return "conversation-unknown";
  const lifecycle = await io.lifecycle(cand.conversationId, cand.sessionId);
  if (!lifecycle) return "lifecycle-unknown";
  if (lifecycle.hideStateKnown !== true || lifecycle.source !== "lifecycle") return "lifecycle-degraded";
  if (!lifecycle.status || !["active", "completed"].includes(lifecycle.status)) return "lifecycle-unknown";
  if (lifecycle.inboxPinnedAt === undefined || lifecycle.hasPendingMessages === undefined) return "lifecycle-degraded";
  if (lifecycle.inboxPinnedAt !== null) return "pinned";
  if (lifecycle.hasPendingMessages !== false) return "pending-messages";
  // An armed /loop wakeup is a timer inside the agent process. Parking the pane
  // kills it, and nothing resumes a parked session when it comes due, so the
  // loop would silently stop. A server too old to say counts as unknown.
  if (lifecycle.loopState === undefined) return "lifecycle-degraded";
  if (lifecycle.loopState && isLoopFresh(lifecycle.loopState, io.now())) {
    if (!io.acceptLoop?.(lifecycle.loopState)) return "loop-armed";
  }
  // A borrowed process means the pane belongs to a parent. Killing the tree
  // would kill the parent on the child's behalf.
  if (!await io.canReapPidTree(cand.sessionId)) return "borrowed-process";
  // The delivery facts came from a snapshot taken before the gates above, and
  // each gate can wait seconds on a stat, a transcript tail and a Convex round
  // trip. A message that started delivering inside that window is already
  // marked delivered, so read the facts again in the instant before the kill.
  if (io.deliveryActive(cand.sessionId, cand.conversationId)) return "in-flight-messages";
  return null;
}

// ─── The exits a park expects ───────────────────────────────────────────────
// The exits a hibernation park expects. A park stops a session's agent (a
// pane's kill, an SDK host's stop), and that agent's last "stopped" must not
// read as a session that ended: while the park commits it is held, and replayed
// if the park does not happen; once parked it is dropped. A wake clears the
// record (the daemon's clearHibernationPark).


export type HibernationExit = { phase: "committing" | "parked"; replayStop?: () => void };
export const expectedHibernationExits = new Map<string, HibernationExit>();

/** True when this "stopped" belongs to a park, which holds it (committing) or drops it (parked). */
export function deferHibernationHookStop(sessionId: string, status: AgentStatus, replay: () => void): boolean {
  const expected = expectedHibernationExits.get(sessionId);
  if (!expected || status !== "stopped") return false;
  if (expected.phase === "committing") expected.replayStop = replay;
  return true;
}

/**
 * The park of `sessionId` is about to stop its agent. Returns the settle: true
 * once the agent is parked (its stops are dropped from then on), false when the
 * park did not happen (a held stop is replayed). A false after a true, or after
 * a wake cleared the record, changes nothing.
 */
export function expectHibernationExit(sessionId: string): (parked: boolean) => void {
  const expected: HibernationExit = { phase: "committing" };
  expectedHibernationExits.set(sessionId, expected);
  return (parked) => {
    if (expected.phase === "parked" || expectedHibernationExits.get(sessionId) !== expected) return;
    if (parked) {
      expected.phase = "parked";
      delete expected.replayStop;
      return;
    }
    expectedHibernationExits.delete(sessionId);
    expected.replayStop?.();
  };
}

// ─── Parking a session an SDK host runs ─────────────────────────────────────
// A session the Claude SDK backend hosts (`cast _claude-sdk-host`), parked by
// `cast hibernate` or by the idle pass (DEFAULT_SDK_IDLE_PARK_MS).
//
// A tmux session is parked by killing its pane. An SDK session has no pane:
// its claude runs under a host process, so the park stops that host and keeps
// the conversation's binding (ClaudeSdkBackend.park). Everything else is the
// pane park's, passed in by the daemon: the same refusals, the same expected
// exit that keeps the stop from reading as a session that ended, the same park
// ledger and hibernated stamp. Waking needs nothing of its own. A send and
// `cast wake` both reach a bound conversation whose host is gone through the
// backend's ensure(), which starts a host resuming the transcript, and the
// daemon's bind for that resume clears the park. Stopping the host ends its
// claude, and claude ends the MCP servers it started.

export interface SdkParkBackend {
  isRunning(conversationId: string): boolean;
  hostSnapshot(conversationId: string): { startedAt: number } | null | undefined;
  park(conversationId: string, hooks: { ready: () => boolean | Promise<boolean>; parked: () => void }): Promise<boolean>;
}

export interface SdkParkDeps {
  backend: SdkParkBackend;
  /** Every gate a pane park applies (hibernationRefusalReason), or null. */
  refusal: () => Promise<string | null>;
  /** The candidate's status still holds and nothing is being delivered to it. */
  unchanged: () => boolean;
  /** The session's Claude transcript, or null when there is none. */
  transcript: () => string | null;
  /** Work running inside Claude's process (inProcessWorkRefusal), counted from `sinceMs`. */
  workRefusal: (transcriptPath: string, sinceMs: number) => Promise<string | null>;
  /** The host's exit is about to be the park's. Returns the settle: true once parked, false when it was not. */
  expectExit: () => (parked: boolean) => void;
  /** Record the park: the ledger, the hibernated status and stamp, the heartbeat. */
  markParked: () => void;
}

/** What the idle pass reads off the backend to list the sessions it hosts. */
export interface SdkHostList {
  conversations(): string[];
  sessionFor(conversationId: string): string | undefined;
  specFor(conversationId: string): { agent?: string } | undefined;
  isRunning(conversationId: string): boolean;
}

/**
 * The Claude sessions whose host runs here and that are not parked: what the
 * idle pass parks from. A Grok session has no Claude transcript for the gates
 * to read, so it is left out rather than refused every hour.
 */
export function sdkHostedSessions(backend: SdkHostList, parked: (sessionId: string) => boolean): Array<{ sessionId: string; conversationId: string }> {
  const out: Array<{ sessionId: string; conversationId: string }> = [];
  for (const conversationId of backend.conversations()) {
    const sessionId = backend.sessionFor(conversationId);
    if (!sessionId || parked(sessionId) || !backend.isRunning(conversationId)) continue;
    if ((backend.specFor(conversationId)?.agent ?? "claude") !== "claude") continue;
    out.push({ sessionId, conversationId });
  }
  return out;
}

const parking = new Set<string>();

/** Park one SDK-hosted session. Null when parked, else the refusal. */
export async function parkSdkHostedSession(cand: HibernationCandidate, conversationId: string, d: SdkParkDeps): Promise<string | null> {
  if (parking.has(cand.sessionId)) return "in-flight-messages";
  if (!d.backend.isRunning(conversationId)) return "no-live-host";
  parking.add(cand.sessionId);
  let settle: ((parked: boolean) => void) | undefined;
  try {
    const refusal = await d.refusal();
    if (refusal) return refusal;
    const transcript = d.transcript();
    if (!transcript) return "not-a-claude-transcript";
    // The host starts before its claude, so this counts at least all of claude's work.
    const work = await d.workRefusal(transcript, d.backend.hostSnapshot(conversationId)?.startedAt ?? -Infinity);
    if (work) return work;
    const stopped = await d.backend.park(conversationId, {
      ready: () => {
        if (!d.unchanged()) return false;
        settle = d.expectExit();
        return true;
      },
      parked: () => {
        settle!(true);
        settle = undefined;
        d.markParked();
      },
    });
    return stopped ? null : "evidence-changed";
  } catch {
    return "evidence-unavailable";
  } finally {
    settle?.(false);
    parking.delete(cand.sessionId);
  }
}
