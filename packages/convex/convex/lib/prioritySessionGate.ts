// A priority's orchestrator, its own session (priorities.session_id): whether
// it is alive, and whether it runs the priority. Everyone with Priorities may
// start one, from the priority's goal line; nothing else does. Leaf, no
// function definitions, so lib/priorityLinks and the readers import it freely.

import type { Doc, Id } from "../_generated/dataModel";
import { PRIORITY_SESSIONS_EXPERIMENT } from "@codecast/shared/contracts/priorities";
import { isClosedRow } from "@codecast/shared/contracts";
import { hasExperiment } from "./experiments";
import { prioritiesOn } from "./priorityPassSchedule";
import { priorityOfOwnSession } from "./prioritySessionRow";

/**
 * A closed orchestrator: gone, killed, closed (mid-turn included), ended or completed. No note, call
 * or wake reaches it or replaces it; its owner writing in it brings it back.
 * One parked on a usage limit or an offline host is none of these.
 */
export function sessionDead(c: Pick<Doc<"conversations">, "inbox_killed_at" | "inbox_closed_at" | "inbox_dismissed_at" | "inbox_stashed_at" | "inbox_stash_hidden" | "ended_at" | "status"> | null): boolean {
  return !c || c.inbox_killed_at != null || isClosedRow(c) || c.ended_at != null || c.status === "completed";
}

/**
 * When orchestrators stopped needing the experiment (ct-120892). One started before this, whose owner is not in
 * the experiment, was asleep, and Ashot ruled those be left alone: it stays asleep until its owner writes in it.
 */
export const LEFT_ASLEEP_BEFORE = Date.UTC(2026, 11, 29, 17, 30);

/** An orchestrator left asleep (LEFT_ASLEEP_BEFORE), closed or not: it counts as none, and its own CLI writes are refused. */
export async function leftAsleep(ctx: { db: any }, conv: Pick<Doc<"conversations">, "user_id" | "started_at" | "last_person_turn_at">): Promise<boolean> {
  return conv.started_at < LEFT_ASLEEP_BEFORE && (conv.last_person_turn_at ?? 0) < LEFT_ASLEEP_BEFORE && !(await hasExperiment(ctx, conv.user_id, PRIORITY_SESSIONS_EXPERIMENT));
}

/** Whether the priority's orchestrator was left asleep (leftAsleep). */
export async function orchestratorLeftAsleep(ctx: { db: any }, p: Pick<Doc<"priorities">, "session_id">): Promise<boolean> {
  const conv: Doc<"conversations"> | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  return !!conv && (await leftAsleep(ctx, conv));
}

/** The priority's running orchestrator, or null: none was started, it is closed (sessionDead), or it was left asleep (leftAsleep). */
export async function liveOrchestrator(ctx: { db: any }, p: Pick<Doc<"priorities">, "session_id">): Promise<Doc<"conversations"> | null> {
  const conv: Doc<"conversations"> | null = p.session_id ? await ctx.db.get(p.session_id) : null;
  return !conv || sessionDead(conv) || (await leftAsleep(ctx, conv)) ? null : conv;
}

/** The priority whose orchestrator this conversation is, when it is closed (sessionDead); null for a running one and every other session. */
export async function closedOrchestratorOf(ctx: { db: any }, conv: Doc<"conversations">): Promise<Doc<"priorities"> | null> {
  return sessionDead(conv) ? await priorityOfOwnSession(ctx, conv) : null;
}

/**
 * Its orchestrator judges its done (shared pathStatus `sessionRun`): priorities
 * are on in its workspace and its orchestrator runs. One with none, or a closed
 * one, finishes and goes quiet by its path, since nobody would judge it.
 */
export async function sessionRun(ctx: { db: any }, p: Pick<Doc<"priorities">, "workspace" | "session_id">): Promise<boolean> {
  return !!p.session_id && (await prioritiesOn(ctx, p.workspace)) && !!(await liveOrchestrator(ctx, p));
}

/**
 * What the `priority_sessions` experiment still decides, and all it decides:
 * the listener reads this person's private calls (priorityCallReads
 * listenerReadsCall), and their sessions are filed as they appear where their
 * team has no priority_classifier flag (lib/priorityClassifierHook
 * classifierOn). Neither may widen to someone who did not opt in to it.
 */
export async function privateCallsAndFiling(ctx: { db: any }, userId: Id<"users">, workspace: string): Promise<boolean> {
  return (await hasExperiment(ctx, userId, PRIORITY_SESSIONS_EXPERIMENT)) && (await prioritiesOn(ctx, workspace));
}
