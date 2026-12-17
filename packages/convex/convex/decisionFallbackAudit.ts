import { v } from "convex/values";
import { internalQuery } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { isWholeWorkspaceRole } from "@codecast/shared/contracts/orgLead";
import { peopleFor, routeFor } from "./sessionDecisions";
import { routeByArea } from "./decisionRouting";

type Ctx = { db: any };
type DecisionRow = Doc<"session_decisions">;

const OPEN_CAP = 2000;

export type FallbackCard = {
  short_id?: string;
  question: string;
  conversation: string;
  heard_by: string;
  asked_now: string[];
  goes_to: "area" | "line" | "owners" | "admins" | "passed";
  people: string[];
  ladder: string[];
  hears: string | null;
};

async function nameOf(ctx: Ctx, id: Id<"users">): Promise<string> {
  const u = await ctx.db.get(id);
  return u?.name || u?.github_username || String(id);
}

async function handleOf(ctx: Ctx, id: Id<"org_roles">): Promise<string> {
  const r = await ctx.db.get(id);
  return r?.handle ? `@${r.handle}` : String(id);
}

export async function workspaceFallbackCardsCore(ctx: Ctx, args: { team_id?: Id<"teams">; now: number }): Promise<{ considered: number; cards: FallbackCard[] }> {
  const open: DecisionRow[] = args.team_id
    ? await ctx.db.query("session_decisions").withIndex("by_team_status_created", (q: any) => q.eq("team_id", args.team_id).eq("status", "pending")).order("desc").take(OPEN_CAP)
    : await ctx.db.query("session_decisions").withIndex("by_status_created", (q: any) => q.eq("status", "pending")).order("desc").take(OPEN_CAP);
  const cards: FallbackCard[] = [];
  for (const row of open) {
    if (row.trial || row.addressed || !row.hops?.length) continue;
    const first = await ctx.db.get(row.hops[0].role_id);
    if (!first || !isWholeWorkspaceRole(first)) continue;
    const conversation = await ctx.db.get(row.conversation_id);
    if (!conversation) continue;
    const task = row.task_id ? await ctx.db.get(row.task_id) : null;
    const proposal = await ctx.db.query("expectation_proposals").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).first();
    const asStation = proposal?.conversation_id && String(proposal.conversation_id) !== String(conversation._id) ? await ctx.db.get(proposal.conversation_id) : undefined;
    const routed = await routeFor(ctx, conversation, args.now, task, asStation);
    if (routed.ladder.hops.some((h) => String(h.role_id) === String(first._id))) continue;
    const kept = row.holder?.kind === "user" ? (row.holder.id as Id<"users">) : row.asked_user_ids?.[0];
    const areaOwner = row.passed_to ? null : await routeByArea(ctx, { conversation, task, category: row.category ?? "unknown", team_id: row.team_id, addressed: false, trial: routed.trial, charted: !!routed.role || routed.ladder.hops.length > 0, workflow_run_id: row.workflow_run_id, keep: kept, now: args.now, preview: true });
    const people = row.passed_to ? row.asked_user_ids ?? [] : areaOwner ? [areaOwner] : routed.people;
    const owners = await peopleFor(ctx, conversation);
    const goes_to: FallbackCard["goes_to"] = row.passed_to ? "passed" : areaOwner ? "area" : owners.length ? "owners" : routed.ladder.firstPersonId ? "line" : "admins";
    cards.push({
      short_id: row.short_id,
      question: row.question.split("\n")[0].slice(0, 160),
      conversation: conversation.short_id ?? String(conversation._id),
      heard_by: await handleOf(ctx, first._id),
      asked_now: await Promise.all((row.asked_user_ids ?? []).map((id) => nameOf(ctx, id))),
      goes_to,
      people: await Promise.all(people.map((id) => nameOf(ctx, id))),
      ladder: await Promise.all(routed.ladder.hops.map((h) => handleOf(ctx, h.role_id))),
      hears: routed.hears && !row.passed_to ? `@${routed.hears.handle}` : null,
    });
  }
  return { considered: open.length, cards };
}

export const workspaceFallbackCards = internalQuery({
  args: { team_id: v.optional(v.id("teams")) },
  handler: (ctx, args) => workspaceFallbackCardsCore(ctx, { team_id: args.team_id, now: Date.now() }),
});
