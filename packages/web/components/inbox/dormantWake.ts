// The web layer over what wakes a Dormant session (the shared core,
// packages/shared/contracts/dormantWake.ts): the words its row in the Dormant
// section and the header chip carry, and which trigger rows a session's card
// holds.
import type { DormantWake as SharedDormantWake } from "@codecast/shared/contracts/dormantWake";
import { queuedWords } from "@codecast/shared/contracts";
import { machineWaitTitle } from "../../lib/machineWait";
import type { InboxSession } from "../../store/inboxStore";
import { fmtClock, fmtDuration } from "../triggerCadence";
import { waitedFor } from "../../lib/threadState";
import { taskDisplayTitle, type TaskRow, type TriggerRow } from "../triggerTasks";

export { dormantWakeOf, isLivePark, serverParkOf, type DormantWakeSession } from "@codecast/shared/contracts/dormantWake";

export type DormantWake = SharedDormantWake<TriggerRow>;

// The words for a wake, shared by a Sleeping row's under-line and the
// conversation header's chip (both through ActivityLine), so both say the same.
export interface DormantWakeLabel {
  what: string;
  /** When it wakes; a trigger carries its task instead, drawn as its live countdown badge. */
  when: string | { task: TaskRow };
  /** Why the line warns, as its tooltip: an unverified claim, or a server-seen
   *  wake gone quiet past its trust. Null when the wake is one to trust. */
  warn: string | null;
}

export const DORMANT_CLAIM_TITLE = "The agent named a wake nothing here can see. It returns to Needs Input if nothing happens.";
export const DORMANT_UNCONFIRMED_TITLE = "The server saw this wake, but nothing has happened for 3 days; it is yours to check.";

export function dormantWakeLabel(wake: DormantWake, now: number): DormantWakeLabel {
  switch (wake.kind) {
    case "trigger":
      return { what: taskDisplayTitle(wake.row.task) + (wake.others > 0 ? ` +${wake.others}` : ""), when: { task: wake.row.task }, warn: null };
    case "trigger_unloaded":
      return { what: "a trigger fires into it", when: "armed", warn: null };
    case "workflow":
      return { what: `workflow: ${wake.name}`, when: "when it finishes", warn: null };
    case "background":
      return { what: `${wake.count > 1 ? `${wake.count} background tasks` : "background task"}${wake.what ? `: ${wake.what}` : ""}`, when: "when it finishes", warn: null };
    case "workers":
      return { what: "its subagents are still working", when: "when they finish", warn: null };
    case "run":
      return { what: "a run it started", when: "when it ends or asks you", warn: null };
    case "blocker":
      return { what: "a task it waits on", when: "when it closes", warn: null };
    case "worker":
      return { what: "a worker it started", when: "when it reports", warn: null };
    case "priority":
      return { what: "its priority, asleep", when: "when the priority wakes", warn: null };
    case "spawn":
      return { what: "a trigger it armed", when: "when a run wakes it", warn: null };
    case "arriving":
      return { what: "a message on its way", when: "when it arrives", warn: null };
    case "undelivered":
      return { what: machineWaitTitle(wake.machine ?? "its machine"), when: wake.since != null ? waitedFor(wake.since, now) : "", warn: null };
    case "recovery":
      return { what: wake.reason === "auth" ? "stopped by an expired sign-in" : "stopped by a usage limit", when: wake.kept ? "when a message arrives" : "continues by itself", warn: null };
    case "wait":
      return { what: "a pending wait", when: "when it clears", warn: null };
    case "unconfirmed":
      return { what: `${wake.wake === "run" ? "a run it started" : "a pending wait"} · unconfirmed ${fmtDuration(Math.max(0, now - wake.since))}`, when: "yours now", warn: DORMANT_UNCONFIRMED_TITLE };
    case "snoozed":
      return { what: "snoozed until", when: fmtClock(wake.at, now), warn: null };
    case "parked":
      return { what: "parked by you", when: "on next activity", warn: null };
    case "claim":
      return {
        what: wake.what ? `nothing scheduled · ${wake.what}` : "nothing scheduled",
        when: wake.back > now ? `yours in ${fmtDuration(wake.back - now)}` : "yours now",
        warn: DORMANT_CLAIM_TITLE,
      };
    case "queued":
      return { what: queuedWords(wake.place), when: "when a machine has room", warn: null };
  }
}

const triggerRowsIndexes = new WeakMap<TriggerRow[], { bySession: Map<string, number[]>; byTask: Map<string, number[]> }>();

/** The trigger rows a session's card carries: the ones it originates or
 *  created, plus the trigger that spawned it (GlobalSessionPanel's
 *  scheduleBarRowsFor, for one session). */
export function sessionTriggerRows(rows: TriggerRow[], session: Pick<InboxSession, "_id" | "agent_task_id">): TriggerRow[] {
  let index = triggerRowsIndexes.get(rows);
  if (!index) {
    const bySession = new Map<string, number[]>();
    const byTask = new Map<string, number[]>();
    const add = (map: Map<string, number[]>, id: string | undefined | null, i: number) => {
      if (!id) return;
      const held = map.get(id);
      if (held) held.push(i); else map.set(id, [i]);
    };
    for (let i = 0; i < rows.length; i++) {
      const task = rows[i].task;
      add(bySession, task.originating_conversation_id, i);
      if (task.created_by_conversation_id !== task.originating_conversation_id) add(bySession, task.created_by_conversation_id, i);
      add(byTask, task._id, i);
    }
    triggerRowsIndexes.set(rows, index = { bySession, byTask });
  }
  const own = index.bySession.get(session._id) ?? [];
  const spawned = session.agent_task_id ? index.byTask.get(session.agent_task_id) ?? [] : [];
  // Merge the two ordered index lists, keeping each matching row once.
  // Return a fresh array so a caller's sort cannot change the shared index.
  const out: TriggerRow[] = [];
  let a = 0, b = 0;
  while (a < own.length || b < spawned.length) {
    const i = Math.min(own[a] ?? Infinity, spawned[b] ?? Infinity);
    out.push(rows[i]);
    if (own[a] === i) a++;
    if (spawned[b] === i) b++;
  }
  return out;
}
