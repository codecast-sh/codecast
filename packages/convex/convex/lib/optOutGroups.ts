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
//
// A deleted group takes the source's counters down (groups_open and the per-status counts) and its untasked signals
// with it, the way replayIssues.clearGroups does (lib/groupCounts.ts). Its transitions (external_events) have no index
// that names the group, so they are found by the source's time index, between the group's first_seen less an hour and
// its updated_at plus an hour: a transition stamped outside that window stays, pointing at a group that is gone.
//
// The proof reads rows too (the group's samples, aliases and the source's events in that window), so each group's
// proof is charged to the page's budget (PROOF_ROWS_PER_UNIT rows a unit, a sample SAMPLE_READ_UNITS). A page stops
// taking groups once the budget is spent and leaves the rest for the next one, but always finishes the first, so a page
// never does zero work. A group whose proof would not fit what is left waits for the next page too.
//
// A sample is the one big row (a stack, a context, tags): at the caps of the ingest door it holds SAMPLE_MAX_BYTES, and
// a page that read 20 of them for a proof beside the 50 it found by the person's index went past the 16 MiB a Convex
// transaction may read. The caps count characters while Convex counts bytes, so SAMPLE_MAX_BYTES counts a character at
// its widest, and the page's charge for a sample comes from it.
import type { Doc, Id } from "../_generated/dataModel";
import { GROUP_RULES, INGEST_LIMITS as L } from "@codecast/shared/contracts/ingest";
import { patchReplay } from "./replayIndex";
import { GROUP_USERS_MAX, tallyFields, tallyJson, tallyOf, withTally } from "./groupWrite";
import { userKeys } from "./groupPeople";
import { deleteUntaskedSignals, dropGroupsFromStats } from "./groupCounts";

type Ctx = { db: any; scheduler: any };
/** Cost units: a sample is a row and its group's counts, an alias is a row. */
export const COST = { sample: 2, alias: 1 } as const;
/**
 * The most bytes one stored occurrence can hold. A character is up to 3 bytes of UTF-8, and JSON writes a control
 * character as 6 (tags are stored as JSON, whose size is capped per key and value, not as a whole). The first term is
 * the message, stack, url and the six names (user id, email, name, replay id, release, environment); the second is
 * the context, the third the tags with their quoting; the last is the row's own fields and ids.
 */
export const SAMPLE_MAX_BYTES = 3 * (L.message_chars + L.stack_chars + L.url_chars + 6 * L.name_chars) + 3 * L.object_chars + L.object_keys * (6 * (L.name_chars + L.tag_value_chars) + 6) + 1024;
/** Bytes of sample reads one cost unit stands for: a page's whole budget (100 units) is 4 MiB of them, so with the proof of its first group on top a page stays well under Convex's 16 MiB of reads. */
export const READ_UNIT_BYTES = 40 * 1024;
/** Cost units a sample read is charged. */
export const SAMPLE_READ_UNITS = Math.ceil(SAMPLE_MAX_BYTES / READ_UNIT_BYTES);
/** What a sample the page found costs: its read, or the writes it brings, whichever is more. */
const SAMPLE_UNITS = Math.max(COST.sample, SAMPLE_READ_UNITS);
/** Rows of the source's events read in a group's window to find its transitions: past this the group is not proven alone and stays. */
const TRANSITIONS_READ = 200;
/** Rows a group's proof reads for one cost unit: reads are cheaper than the writes a unit is made of, but not free (Convex stops a mutation that reads too many). */
export const PROOF_ROWS_PER_UNIT = 10;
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

/**
 * Removes the person's aliases in one group. Answers how many rows went. The group's people count goes down by one only
 * when their id alias goes (here, or `idGone`: the caller took it already), never for another key alone. The id alias is
 * written with every occurrence they sent and removed once, so the count falls once per person per group however many
 * pages their samples there span (a later page that finds only a second name takes nothing off).
 */
async function dropAliases(ctx: Ctx, groupId: Id<"event_groups">, keys: Iterable<string>, idKey: string, idGone = false): Promise<number> {
  let removed = 0;
  for (const key of keys) {
    for (const r of await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", groupId).eq("user_key", key)).take(ALIASES_READ)) {
      await ctx.db.delete(r._id);
      removed++;
      if (key === idKey) idGone = true;
    }
  }
  if (idGone) await shrinkGroup(ctx, groupId, "users", 1);
  return removed;
}

type Proof = { samples: Doc<"event_samples">[]; transitions: Doc<"external_events">[] };

/**
 * Whether nothing but this person's occurrences made the group: the proof a group may go, and the cost units its reads
 * are charged. Reads, writes nothing. `later` when the group's samples would cost more than `room` units: the page
 * leaves it for the next one.
 */
async function theirsAlone(ctx: Ctx, group: Doc<"event_groups">, userId: Id<"users">, keys: ReadonlySet<string>, room: number): Promise<{ proof: Proof | null; units: number } | "later"> {
  let rows = 2;
  const live = await withTally(ctx, group);
  // A group that counted more than the samples it keeps holds occurrences of others: no sample is read to find out (a full set of them is megabytes).
  if (group.kind !== "error" || !live.count || live.count > GROUP_RULES.samples_per_group || live.signal_task_id || live.fix_conversation_id || live.promotion_due || live.external) return { proof: null, units: Math.ceil(rows / PROOF_ROWS_PER_UNIT) };
  if ((live.count + 1) * SAMPLE_READ_UNITS > room) return "later";
  const samples: Doc<"event_samples">[] = await ctx.db.query("event_samples").withIndex("by_group_at", (q: any) => q.eq("group_id", group._id)).take(GROUP_RULES.samples_per_group + 1);
  const charged = () => samples.length * SAMPLE_READ_UNITS + Math.ceil(rows / PROOF_ROWS_PER_UNIT);
  if (samples.length !== live.count || samples.some((s) => s.user?.id !== String(userId))) return { proof: null, units: charged() };
  const aliases: Doc<"event_group_users">[] = await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", group._id)).take(ALIASES_READ + 1);
  rows += aliases.length;
  // The keys of the samples read here, not only of the page's: a page boundary can split a group's samples that carry different names.
  const theirs = new Set([...keys, ...samples.flatMap((s) => userKeys(s.user))]);
  if (aliases.length > ALIASES_READ || aliases.some((a) => !theirs.has(a.user_key))) return { proof: null, units: charged() };
  const events: Doc<"external_events">[] = await ctx.db
    .query("external_events")
    .withIndex("by_source_created", (q: any) => q.eq("source_id", group.source_id).gte("created_at", group.first_seen - HOUR_MS).lte("created_at", group.updated_at + HOUR_MS))
    .take(TRANSITIONS_READ + 1);
  rows += events.length;
  if (events.length > TRANSITIONS_READ) return { proof: null, units: charged() };
  return { proof: { samples, transitions: events.filter((e) => e.group_id === group._id) }, units: charged() };
}

/** A proven group removed with everything of its own: samples, aliases, tally, transitions, signals, its place in the source's counters, and the links recordings hold to it. */
async function deleteGroup(ctx: Ctx, group: Doc<"event_groups">, proof: Proof): Promise<void> {
  for (const s of proof.samples) {
    const replay: Doc<"replays"> | null = s.replay_id ? await ctx.db.get(s.replay_id) : null;
    if (replay?.group_ids.some((g) => g === group._id)) await patchReplay(ctx, replay, { group_ids: replay.group_ids.filter((g) => g !== group._id) });
    await ctx.db.delete(s._id);
  }
  for (const r of await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", group._id)).collect()) await ctx.db.delete(r._id);
  for (const r of await ctx.db.query("event_group_tallies").withIndex("by_group", (q: any) => q.eq("group_id", group._id)).collect()) await ctx.db.delete(r._id);
  for (const e of proof.transitions) await ctx.db.delete(e._id);
  const source: Doc<"event_sources"> | null = await ctx.db.get(group.source_id);
  if (source) {
    await deleteUntaskedSignals(ctx, source, group.short_id);
    await dropGroupsFromStats(ctx, source, [group.status]);
  }
  await ctx.db.delete(group._id);
}

/** One page of the person's occurrences removed, group by group. Answers the cost units it spent. */
export async function purgeSamples(ctx: Ctx, userId: Id<"users">, user: { email?: string; name?: string } | null, budget: number): Promise<number> {
  const limit = Math.max(1, Math.floor(budget / SAMPLE_UNITS));
  const rows: Doc<"event_samples">[] = await ctx.db.query("event_samples").withIndex("by_user_at", (q: any) => q.eq("user.id", String(userId))).take(limit);
  const byGroup = new Map<Id<"event_groups">, Doc<"event_samples">[]>();
  for (const s of rows) byGroup.set(s.group_id, [...(byGroup.get(s.group_id) ?? []), s]);
  let spent = 0;
  for (const [groupId, samples] of byGroup) {
    // The rows of the groups left over stay and are found again by the next page. The first group is always taken.
    if (spent >= budget) break;
    const group: Doc<"event_groups"> | null = await ctx.db.get(groupId);
    const keys = new Set([...accountKeys(userId, user), ...samples.flatMap((s) => userKeys(s.user))]);
    const found = group ? await theirsAlone(ctx, group, userId, keys, spent === 0 ? Infinity : budget - spent - samples.length * SAMPLE_UNITS) : { proof: null, units: 0 };
    if (found === "later") return Math.max(spent, budget);
    spent += samples.length * SAMPLE_UNITS + found.units;
    if (group && found.proof) {
      await deleteGroup(ctx, group, found.proof);
      continue;
    }
    for (const s of samples) await ctx.db.delete(s._id);
    if (!group) continue;
    await shrinkGroup(ctx, groupId, "sample_count", samples.length);
    spent += (await dropAliases(ctx, groupId, keys, String(userId).toLowerCase())) * COST.alias;
  }
  // A full read says more may follow, whatever an odd budget left over: the caller schedules the next page on a spent budget.
  return rows.length >= limit ? Math.max(spent, budget) : spent;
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
    spent += (await dropAliases(ctx, r.group_id, keys.filter((k) => k !== idKey), idKey, true)) * COST.alias;
  }
  return spent;
}
