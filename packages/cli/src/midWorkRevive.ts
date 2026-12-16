// Whether a session whose agent process died mid-work is brought back.
//
// The watchdog finds sessions whose status file went stale and whose process
// is gone. For a session that had finished its turn and its work that is the
// end: marking it completed is right. For one waiting on its own background
// work (a workflow, a background command, a monitor), the death was an
// accident: a tmux server restart, a daemon restart, a crash. The work
// inside the process died with it, and before this nothing brought it back, so
// the session sat "stopped" until a person noticed and typed "continue"
// (jx7e4fy, 2026-10-03 and twice on 2026-10-05, eight hours each time).
//
// So the watchdog asks this module first. A revive is an ordinary message
// queued to the conversation: delivery resumes the dead session and the agent
// reads it as its next turn, alongside Claude Code's own notes about which
// background tasks the exit stopped. No filesystem besides the ledger, no
// tmux, no daemon import, so the test never loads daemon.ts.

import fs from "node:fs";
import path from "node:path";
import { MID_WORK_REVIVE_MESSAGE, reviveClientId } from "@codecast/shared/contracts";
import { workflowRunLastActivity } from "./workflowRunLive.js";
import { writeFileAtomic } from "./fsAtomic.js";

// The statuses this module revives: a session whose turn had ENDED but whose
// work had not. A death mid-turn is the turn claim's (turnClaims.ts): the
// claim says exactly which turns were open and counts their resumes. What is
// left here is a finished turn that still owns work. "waiting" is the
// daemon's word for a finished turn that still owns background work (a
// workflow, a background command, a monitor). "dormant" waits on a machine: a
// trigger or a message wakes it through delivery, which resumes a dead
// process anyway, but a wake the session armed inside its own process (a
// background command, a Monitor) died with it and never fires. The Implement
// hand of ct-59998 pinned dormant on a background check and a Monitor, the
// machine restarted under it, and its run sat waiting on a wake that no
// longer existed (2026-10-16). So a dormant session is revived when its
// transcript still holds open background work (ReviveFacts.wakeDiedWithProcess).
export const REVIVABLE_STATUSES: ReadonlySet<string> = new Set(["waiting"]);
// What the watchdog asks midWorkReviveDecision about, and keeps the status file of.
export const REVIVE_CANDIDATE_STATUSES: ReadonlySet<string> = new Set([...REVIVABLE_STATUSES, "dormant"]);
// Status files kept for the long TTL: the turn or its work was unfinished.
const UNFINISHED_STATUSES: ReadonlySet<string> = new Set([...REVIVE_CANDIDATE_STATUSES, "working", "thinking", "compacting"]);

// A session silent this long died on work nobody would expect to resume now;
// the first pass after this ships must not wake sessions that died days ago.
export const REVIVE_MAX_AGE_MS = 12 * 60 * 60 * 1000;

// A session that dies again and again after each revive has a problem a
// continue will not fix. After this many revives inside the window it is left
// stopped for a person to look at.
export const REVIVE_BUDGET = 3;
export const REVIVE_BUDGET_WINDOW_MS = 6 * 60 * 60 * 1000;

// Each revive resumes a process whose first request carries its whole context.
// A mass death (a tmux server restart takes every pane) would otherwise resume
// dozens at once and spike load and the provider's per-minute cap. The rest
// wait for the next watchdog pass, five minutes later.
export const REVIVE_MAX_PER_PASS = 3;

// Which dead sessions a pass revives first. A station hand of a workflow run
// has a runner waiting on it within the station's timeout, and the run fails
// at that timeout; an interactive session only waits a few minutes longer. So
// station hands go first. A hand opens with its station brief, which names
// the run (runner.ts stationBrief); a hand whose run ended was stopped with
// it (workflow_runs.stopStationHands) and is declined as retired anyway.
// The head is raw transcript JSON, where the brief's quotes read \".
const STATION_OPENING_RE = /the \\?"[^"\n]*?\\?" step of workflow [^\n(]* \(run \w+\)/;
export function isStationHandOpening(head: string): boolean {
  return STATION_OPENING_RE.test(head);
}
export function stationHandsFirst<T>(items: readonly T[], isStation: (item: T) => boolean): T[] {
  return [...items.filter(isStation), ...items.filter((item) => !isStation(item))];
}

// The web recognizes it by content (isMidWorkReviveNotice) to render it as
// a restart rule and keep it out of the sticky prompt.
export const REVIVE_MESSAGE = MID_WORK_REVIVE_MESSAGE;

// Shares the recovery prefix family (isRecoveryContinueClientId), so the web
// shows it as the system's message rather than the person's. Minute-bucketed
// like blockedContinueClientId: a pass that runs twice cannot double-queue.
export { reviveClientId };

export type ReviveLifecycle = {
  hideStateKnown?: boolean;
  inboxKilledAt?: number | null;
  inboxDismissedAt?: number | null;
} | null | undefined;

// The status cleanup's retention. A status file that says the turn was not
// over is the watchdog's only evidence that a session died mid-work, and the
// watchdog removes it itself once the process is gone. A session waiting on a
// workflow writes no status for hours, so a one-hour cutoff deleted the file
// of a live session: fdf643a3 ended its turn at 02:00Z on 2026-10-06 with a
// workflow running, lost its file to the cleanup at 04:36Z, died with twenty
// other sessions at 04:41Z, and was the one the watchdog never saw. The long
// bound only clears files the watchdog never settles (a session that moved to
// another machine).
export const UNFINISHED_STATUS_FILE_TTL_MS = 3 * 24 * 60 * 60 * 1000;

// A session whose pane still lives keeps its file whatever it says. After a
// daemon restart empties the in-memory statuses, that file is the only record
// that an idle session is idle (knownAgentStatus); deleting it an hour after the
// turn ended left every idle session "status-unknown" to hibernation after each
// restart, and no pass parked one (2026-12-15: 228 of 287 on one Mac).
export function statusFileExpired(status: string | undefined, mtimeMs: number, now: number, finishedTtlMs: number, paneLive = false): boolean {
  if (paneLive) return false;
  const ttl = UNFINISHED_STATUSES.has(status ?? "") ? UNFINISHED_STATUS_FILE_TTL_MS : finishedTtlMs;
  return now - mtimeMs > ttl;
}

// When a dead session last did anything: its transcript, or any subagent or
// workflow agent it hosted. A session waiting on a workflow wrote its status
// when its turn ended, often hours before the workflow and the process died,
// so the status file's age says nothing about how long ago it was alive.
export async function lastSignOfLifeMs(transcriptPath: string): Promise<number> {
  let latest = await fs.promises.stat(transcriptPath).then((s) => s.mtimeMs, () => 0);
  const subagents = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, ".jsonl"), "subagents");
  const runs = await fs.promises.readdir(path.join(subagents, "workflows")).catch(() => [] as string[]);
  for (const dir of [subagents, ...runs.map((run) => path.join(subagents, "workflows", run))]) {
    latest = Math.max(latest, await workflowRunLastActivity(dir).catch(() => 0));
  }
  return latest;
}

export type ReviveFacts = {
  status: string | undefined;
  /** Time since the session last showed life: its status file, its
   *  transcript, or an agent it hosted (lastSignOfLifeMs). */
  ageMs: number;
  lifecycle: ReviveLifecycle;
  /** The person stopped the turn (Escape, Ctrl+C). */
  interruptedByUser: boolean;
  /** The turn ended on a usage limit; the account recovery chain owns it. */
  limitParked: boolean;
  /** The turn ended on another API error (a 529, "prompt too long"): a continue would fail the same way. */
  turnFailed?: boolean;
  /** A dormant session's transcript still holds background work it armed
   *  (a background command, a Monitor): its wake was inside the process. */
  wakeDiedWithProcess?: boolean;
  /** Earlier revives of this session, epoch ms. */
  priorRevives: readonly number[];
  now: number;
};

export type ReviveDecision = { revive: true } | { revive: false; reason: string };

/**
 * Why a dead session must not be brought back whatever it was doing, or null.
 * Shared with the turn claims (turnClaims.ts), so both revive paths refuse the
 * same sessions.
 */
export function reviveRefusal(f: Pick<ReviveFacts, "lifecycle" | "interruptedByUser" | "limitParked" | "turnFailed">): string | null {
  // Unknown hide state fails toward the old behavior (mark it completed): a
  // revive the person did not want costs a turn, and here nothing says they
  // still hold the session.
  if (!f.lifecycle || !f.lifecycle.hideStateKnown) return "lifecycle-unknown";
  if (retiredByPerson(f.lifecycle)) return "retired";
  return turnEndedRefusal(f);
}

/** A person killed or dismissed the session; a stash keeps the agent running by design, so it does not count. */
export function retiredByPerson(lifecycle: ReviveFacts["lifecycle"]): boolean {
  return !!lifecycle?.hideStateKnown && !!(lifecycle.inboxKilledAt || lifecycle.inboxDismissedAt);
}

/** The transcript says the turn already ended (an interrupt, a usage limit, another API error), or null. Needs no lookup. */
export function turnEndedRefusal(f: Pick<ReviveFacts, "interruptedByUser" | "limitParked" | "turnFailed">): string | null {
  if (f.interruptedByUser) return "interrupted";
  if (f.limitParked) return "limit-parked";
  if (f.turnFailed) return "turn-failed";
  return null;
}

/** Revives inside the budget window, the cap both revive paths share across turns. */
export function recentRevives(prior: readonly number[], now: number): number {
  return prior.filter((t) => now - t < REVIVE_BUDGET_WINDOW_MS).length;
}

export function midWorkReviveDecision(f: ReviveFacts): ReviveDecision {
  const ownWake = f.status === "dormant" && !!f.wakeDiedWithProcess;
  if (!REVIVABLE_STATUSES.has(f.status ?? "") && !ownWake) return { revive: false, reason: "turn-finished" };
  if (f.ageMs > REVIVE_MAX_AGE_MS) return { revive: false, reason: "too-old" };
  const refusal = reviveRefusal(f);
  if (refusal) return { revive: false, reason: refusal };
  if (recentRevives(f.priorRevives, f.now) >= REVIVE_BUDGET) return { revive: false, reason: "budget-spent" };
  return { revive: true };
}

// The ledger: when each conversation was last revived, by either revive path
// (turnClaims.ts too). The daemon restarts often (every source change), so the
// budget has to outlive it; and it is per conversation, so a resume that lands
// on a new session id does not start it over.
type Ledger = Record<string, number[]>;

function readLedger(file: string): Ledger {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed as Ledger : {};
  } catch {
    return {};
  }
}

export function priorRevives(file: string, conversationId: string): number[] {
  const list = readLedger(file)[conversationId];
  return Array.isArray(list) ? list.filter((t) => typeof t === "number") : [];
}

/** Take back a revive recorded at `at` whose message was never queued. */
export function unrecordRevive(file: string, conversationId: string, at: number): void {
  const ledger = readLedger(file);
  const list = ledger[conversationId];
  if (!Array.isArray(list) || !list.includes(at)) return;
  list.splice(list.lastIndexOf(at), 1);
  if (!list.length) delete ledger[conversationId];
  writeFileAtomic(file, JSON.stringify(ledger), { sync: true });
}

export function recordRevive(file: string, conversationId: string, at: number): void {
  const ledger = readLedger(file);
  for (const [id, list] of Object.entries(ledger)) {
    const kept = list.filter((t) => at - t < REVIVE_BUDGET_WINDOW_MS);
    if (kept.length) ledger[id] = kept; else delete ledger[id];
  }
  ledger[conversationId] = [...(ledger[conversationId] ?? []), at];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(ledger), { sync: true });
}
