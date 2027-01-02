// Under the owners model (team feature session_owners) an agent owner answers
// the session's waits: its role, or the session it works for (shared
// agentOwnerOfRow). A role hears through its route up (agentTasks
// routeUpWaitingSession); a parent session is told directly, as a frame queued
// as its next turn. A wait the agent cannot hear, or passes up, escalates to
// the session's people by the shared rule (sessionOwners waitAudience): the
// row is stamped with when, the message count it covers and the person it
// reached that no owner row names (wait_up_at, wait_up_count, wait_up_person),
// and the inbox and the needs-input push both read that one audience.
import type { Id } from "../_generated/dataModel";
import { formatScheduledTask, isClosedSession, waitReachedPeople, agentOwnerOfRow, type InboxAgentOwner } from "@codecast/shared/contracts";
import { routeUpHears, routeUpWaitingSession, waitAlreadyTold, waitEpisode, type RoutedWait } from "./roleRouteUp";
import { enqueuePendingMessage } from "../pendingMessages";
import { inboxOwnersOf, unseatedChild, waitAudienceOf } from "./inboxOwners";
import { pinAsksPerson } from "@codecast/shared/contracts/inboxPlacement";
export { escalateWait } from "./inboxOwners";
import { isSpawnedWorker } from "./workerSettleTrigger";
import { distinctShortRef } from "../conversationSessionLookup";
import { roleMachineAway } from "./orgRoutine";
import { runnerDeviceOf } from "./runnerDevice";
import { notPriorityCard } from "./priorityCardAccess";

export type AgentOwnerRoute = "told" | "already" | "nobody" | "unreachable";

/** The agent that answers the conversation's waits under the model, and
 *  whether the current wait already reached its people. Null off the model.
 *  `orphaned`: no agent answers it and no window seats it (unseatedChild),
 *  so its wait must escalate to seat its person. */
export async function agentOwnerFor(ctx: { db: any }, conv: any): Promise<{ agent: InboxAgentOwner | null; reachedPeople: boolean; orphaned: boolean } | null> {
  const owners = await inboxOwnersOf(ctx, conv);
  if (!owners) return null;
  const row = { ...conv, ...owners };
  const agent = agentOwnerOfRow(row);
  return { agent, reachedPeople: waitReachedPeople(row), orphaned: !agent && await unseatedChild(ctx, conv) };
}

/** The parent session can take a wait now: it exists, nobody retired or
 *  closed it, and its machine is not away (the role path's roleMachineAway).
 *  A closed or away parent still owns the session; it just cannot answer. */
async function reachableParent(ctx: { db: any }, parentId: string): Promise<any | null> {
  const parent = await ctx.db.get(parentId as Id<"conversations">).catch(() => null);
  if (!parent || parent.inbox_killed_at || isClosedSession(parent)) return null;
  if (roleMachineAway(await runnerDeviceOf(ctx, parent), Date.now())) return null;
  return parent;
}

/** Can the agent owner hear a wait at all (for a plain settled turn, whose
 *  verdict the settle classifier gives later)? */
export async function agentOwnerHears(ctx: any, conv: any, agent: InboxAgentOwner): Promise<"hears" | "nobody" | "unreachable"> {
  if (agent.kind === "role") return routeUpHears(ctx, conv);
  return (await reachableParent(ctx, agent.id)) ? "hears" : "unreachable";
}

/** What a session that owns another does about its wait, named by `ref`. */
export const ownedWaitAdvice = (ref: string) =>
  `You own it, so its waits are yours to answer: read it with cast read ${ref} and answer with cast send ${ref}. If a person must decide, pass it up with cast own ${ref} --pass-up.`;

/** A spawned worker's block that asks nothing of the person is its lead's to
 *  clear, for as long as the lead can hear it and still has the worker (a
 *  person who took it over answers for it). Three such blocks went up to their
 *  person, one of them pinned "the lead session picks another machine" (jx77e27r). */
export async function leadHoldsBlock(ctx: any, conv: any): Promise<boolean> {
  if (!isSpawnedWorker(conv) || conv.parent_released_at != null || pinAsksPerson(conv)) return false;
  return !!(await reachableParent(ctx, conv.parent_conversation_id));
}

/** The wait goes to the session's people instead of the session that owns it
 *  (passed up, or that session cannot hear). The stamp keeps its count and
 *  drops its line: the next turn ends the escalation, and the same block then
 *  has to be told to the owner again or nobody holds it. A spawned worker's
 *  stamp belongs to its settle report (workerSettle). */
export async function waitLeftOwner(ctx: any, conv: any): Promise<void> {
  if (!conv.hand_wake_notified_key || isSpawnedWorker(conv)) return;
  const stamp = { hand_wake_notified_key: `${String(conv.hand_wake_notified_key).split(":")[0]}:` };
  await ctx.db.patch(conv._id, stamp);
  Object.assign(conv, stamp);
}

/** Whether a wait says more than the session's open cards already do. With none open it does. A card is an ask of its
 *  own, put to whoever it names, so beside one the pin has to ask something in a "You:" line, and the wait has to reach
 *  someone no card is in front of. */
export async function asksBesideCards(ctx: { db: any }, conv: any): Promise<boolean> {
  const cards: any[] = await ctx.db.query("session_decisions").withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending")).filter(notPriorityCard).take(50);
  if (!cards.length) return true;
  if (conv.thread_state_status !== "blocked" || !pinAsksPerson(conv)) return false;
  const holds = new Set(cards.flatMap((d) => (d.asked_user_ids ?? [d.user_id]).map(String)));
  const audience = await waitAudienceOf(ctx, conv, { agentReachable: false });
  return !!audience?.people.some((id) => !holds.has(String(id)));
}

/** Deliver the wait to the agent owner, once per ask (the route up's own
 *  hand_wake_notified_key episode). A session waiting on its own open
 *  decision tells nobody: a decision goes to people (sessionDecisions
 *  routeFor), as the role path stands down on it too. */
export async function routeWaitToAgentOwner(
  ctx: any,
  conv: any,
  agent: InboxAgentOwner,
  wait: RoutedWait,
): Promise<AgentOwnerRoute> {
  if (agent.kind === "role") return routeUpWaitingSession(ctx, conv, wait);
  if (conv.inbox_killed_at || isClosedSession(conv)) return "nobody";
  const openDecision = await ctx.db
    .query("session_decisions")
    .withIndex("by_conversation_status", (q: any) => q.eq("conversation_id", conv._id).eq("status", "pending"))
    // A priority card sitting in the session is not its question (lib/priorityCardAccess).
    .filter(notPriorityCard)
    .first();
  if (openDecision) return "already";
  const parent = await reachableParent(ctx, agent.id);
  if (!parent) {
    if (!wait.reach) await waitLeftOwner(ctx, conv);
    return "unreachable";
  }
  // A spawned worker already reports its settle to the session it nests under
  // (workerSettle.tellParent), stalls and blocks included.
  if (isSpawnedWorker(conv) && String(parent._id) === String(conv.parent_conversation_id) && String(parent.user_id) === String(conv.user_id)) return "told";
  const state = String(conv.thread_state ?? "").split("\n")[0].slice(0, 200);
  const episode = waitEpisode(conv);
  if (waitAlreadyTold(conv, wait)) {
    // The same block, further on: the stamp follows it unsent, so the wait still
    // counts as standing if the parent ends (notifications standingWait).
    if (!wait.reach && conv.hand_wake_notified_key !== episode) await ctx.db.patch(conv._id, { hand_wake_notified_key: episode });
    return "already";
  }
  if (wait.reach) {
    wait.reach.set(parent._id, "owner");
    return "told";
  }
  // The parent reads and answers by this ref: one that picks out this session even when another shares its short id.
  const shortId = await distinctShortRef(ctx, conv);
  await enqueuePendingMessage(ctx, parent, parent.user_id, {
    content: formatScheduledTask({
      title: `Session ${shortId} waits on you`,
      waiting: { short_id: shortId, title: (conv.title ?? "").slice(0, 80), why: wait.why, since: wait.since, state },
      body: ownedWaitAdvice(shortId),
    }),
    origin: "scheduler",
    client_id: `owner-waits:${conv._id}:${episode}`,
  });
  await ctx.db.patch(conv._id, { hand_wake_notified_key: episode });
  return "told";
}

