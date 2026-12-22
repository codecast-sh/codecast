// The error side of a person's telemetry opt-out (lib/optOutPurge.ts): their occurrences (event_samples), the aliases a
// group counted them by (event_group_users), and the groups that only they ever hit.
//
// A person is counted once in a group whichever of their keys arrived (lib/groupPeople), so their aliases there are
// the keys their samples carried (id, email, name) and the ones their account holds. They are removed per group, and
// only in groups where their id alias or one of their samples was found: another team's end user who shares an email
// with them is not theirs, and their group is never touched.
//
// A group is deleted with its rows only when it is provably theirs alone: every occurrence it counted is a kept
// sample of theirs (the group's count equals its samples, all naming them), no alias of anyone else is held, nothing
// else points at it (a filed task, a started fix, a promotion, an external id), and its transitions fit one bounded
// read. Anything short of that proof leaves the group listed, with its occurrence counts, which name nobody.
import type { Doc, Id } from "../_generated/dataModel";
import { GROUP_RULES } from "@codecast/shared/contracts/ingest";
import { patchReplay } from "./replayIndex";
import { GROUP_USERS_MAX, tallyFields, tallyJson, tallyOf, withTally } from "./groupWrite";
import { userKeys } from "./groupPeople";

type Ctx = { db: any; scheduler: any };
/** Cost units: a sample is a row and its group's counts, an alias is a row. */
export const COST = { sample: 2, alias: 1 } as const;
/** Transition rows read to find a group's own: past this the group is not proven alone and stays. */
const TRANSITIONS_READ = 500;
/** Alias rows read per group to prove nobody else is in it. */
const ALIASES_READ = 30;
const HOUR_MS = 3600_000;

/** The keys a group counted this person by on their account: id, email and name. */
export function accountKeys(userId: Id<"users">, user: { email?: string; name?: string } | null): string[] {
  return userKeys({ id: String(userId), email: user?.email, name: user?.name });
}

/** A group's numeric field on its row and on the tally that may hold it ahead of the row, taken down by `n`. */
export async function shrinkGroup(ctx: Ctx, groupId: Id<"event_groups">, field: "sample_count" | "users", n: number): Promise<void> {
  const group: Doc<"event_groups"> | null = await ctx.db.get(groupId);
  if (!group) return;
  const tally = await tallyOf(ctx, groupId);
  const held = tally ? tallyFields(tally.fields_json) : null;
  // The count stops growing at GROUP_USERS_MAX while alias rows keep arriving, so a group there no longer says how many people it holds: taking one off would only guess.
  if (field === "users" && Math.max(group.users ?? 0, held?.users ?? 0) >= GROUP_USERS_MAX) return;
  if (typeof group[field] === "number") await ctx.db.patch(groupId, { [field]: Math.max(0, (group[field] as number) - n) });
  if (tally && typeof held?.[field] === "number") await ctx.db.patch(tally._id, { fields_json: tallyJson({ ...held, [field]: Math.max(0, (held[field] as number) - n) }) });
}

/** Removes the person's aliases in one group. Answers how many rows went, and takes the group's people count down by one when any did (`alreadyRemoved`: the caller took one already). */
async function dropAliases(ctx: Ctx, groupId: Id<"event_groups">, keys: Iterable<string>, alreadyRemoved = 0): Promise<number> {
  let removed = 0;
  for (const key of keys) {
    for (const r of await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", groupId).eq("user_key", key)).take(ALIASES_READ)) {
      await ctx.db.delete(r._id);
      removed++;
    }
  }
  if (removed + alreadyRemoved) await shrinkGroup(ctx, groupId, "users", 1);
  return removed;
}

/** Whether nothing but this person's occurrences made the group: the proof a group may go. Reads, writes nothing. */
async function theirsAlone(ctx: Ctx, group: Doc<"event_groups">, userId: Id<"users">, keys: ReadonlySet<string>): Promise<{ samples: Doc<"event_samples">[]; transitions: Doc<"external_events">[] } | null> {
  const live = await withTally(ctx, group);
  if (group.kind !== "error" || !live.count || live.signal_task_id || live.fix_conversation_id || live.promotion_due || live.external) return null;
  const samples: Doc<"event_samples">[] = await ctx.db.query("event_samples").withIndex("by_group_at", (q: any) => q.eq("group_id", group._id)).take(GROUP_RULES.samples_per_group + 1);
  if (samples.length !== live.count || samples.some((s) => s.user?.id !== String(userId))) return null;
  const aliases: Doc<"event_group_users">[] = await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", group._id)).take(ALIASES_READ + 1);
  if (aliases.length > ALIASES_READ || aliases.some((a) => !keys.has(a.user_key))) return null;
  const events: Doc<"external_events">[] = await ctx.db
    .query("external_events")
    .withIndex("by_source_created", (q: any) => q.eq("source_id", group.source_id).gte("created_at", group.first_seen - HOUR_MS).lte("created_at", group.updated_at + HOUR_MS))
    .take(TRANSITIONS_READ + 1);
  if (events.length > TRANSITIONS_READ) return null;
  return { samples, transitions: events.filter((e) => e.group_id === group._id) };
}

/** A proven group removed with everything of its own: samples, aliases, tally, transitions, and the links recordings hold to it. */
async function deleteGroup(ctx: Ctx, group: Doc<"event_groups">, proof: NonNullable<Awaited<ReturnType<typeof theirsAlone>>>): Promise<void> {
  for (const s of proof.samples) {
    const replay: Doc<"replays"> | null = s.replay_id ? await ctx.db.get(s.replay_id) : null;
    if (replay?.group_ids.some((g) => g === group._id)) await patchReplay(ctx, replay, { group_ids: replay.group_ids.filter((g) => g !== group._id) });
    await ctx.db.delete(s._id);
  }
  for (const r of await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", group._id)).collect()) await ctx.db.delete(r._id);
  for (const r of await ctx.db.query("event_group_tallies").withIndex("by_group", (q: any) => q.eq("group_id", group._id)).collect()) await ctx.db.delete(r._id);
  for (const e of proof.transitions) await ctx.db.delete(e._id);
  await ctx.db.delete(group._id);
}

/** One page of the person's occurrences removed, group by group. Answers the cost units it spent. */
export async function purgeSamples(ctx: Ctx, userId: Id<"users">, user: { email?: string; name?: string } | null, budget: number): Promise<number> {
  const rows: Doc<"event_samples">[] = await ctx.db.query("event_samples").withIndex("by_user_at", (q: any) => q.eq("user.id", String(userId))).take(Math.max(1, Math.floor(budget / COST.sample)));
  const byGroup = new Map<Id<"event_groups">, Doc<"event_samples">[]>();
  for (const s of rows) byGroup.set(s.group_id, [...(byGroup.get(s.group_id) ?? []), s]);
  let spent = rows.length * COST.sample;
  for (const [groupId, samples] of byGroup) {
    const group: Doc<"event_groups"> | null = await ctx.db.get(groupId);
    const keys = new Set([...accountKeys(userId, user), ...samples.flatMap((s) => userKeys(s.user))]);
    const proof = group ? await theirsAlone(ctx, group, userId, keys) : null;
    if (group && proof) {
      await deleteGroup(ctx, group, proof);
      continue;
    }
    for (const s of samples) await ctx.db.delete(s._id);
    if (!group) continue;
    await shrinkGroup(ctx, groupId, "sample_count", samples.length);
    spent += (await dropAliases(ctx, groupId, keys)) * COST.alias;
  }
  return spent;
}

/**
 * The aliases of the person's id in groups no sample of theirs reaches any more (older than the sample window or
 * trimmed), found by the id alone, with their other keys removed from those groups only. Answers the cost units spent.
 */
export async function purgeAliases(ctx: Ctx, userId: Id<"users">, user: { email?: string; name?: string } | null, budget: number): Promise<number> {
  const keys = accountKeys(userId, user);
  const idKey = String(userId).toLowerCase();
  const rows: Doc<"event_group_users">[] = await ctx.db.query("event_group_users").withIndex("by_user_key", (q: any) => q.eq("user_key", idKey)).take(Math.max(0, Math.floor(budget / COST.alias)));
  let spent = rows.length * COST.alias;
  for (const r of rows) {
    await ctx.db.delete(r._id);
    spent += (await dropAliases(ctx, r.group_id, keys.filter((k) => k !== idKey), 1)) * COST.alias;
  }
  return spent;
}
