// Who said each line of a voice note, on the server side
// (docs/architecture/speaker-attribution.md). A leaf: validators and read
// helpers only, so the schema and every module that prints a line may import it.
import { v } from "convex/values";
import {
  resolveLineSpeaker,
  wireSpeakers,
  type CallSpeaker,
  type SpeakerRoster,
  type WireCallSpeaker,
} from "@codecast/shared/contracts";
import { emailHidden, foldedText, hiddenAddressesOf, hidingAddresses, NEUTRAL_TEAMMATE, personNameFor } from "./personNaming";

/** One entry of `transcripts.speakers`: who voice cluster `key` is. */
export const callSpeakerValidator = v.object({
  key: v.string(),
  user_id: v.optional(v.id("users")),
  name: v.optional(v.string()),
  source: v.union(v.literal("voice"), v.literal("person"), v.literal("track")),
  score: v.optional(v.number()),
  by: v.optional(v.id("users")),
  at: v.optional(v.number()),
});

/** The one door a call's names leave the server by (docs/architecture/speaker-attribution.md). A stored `participants`,
 *  `speakers` or `speaker_name` is turned into a name that is sent, printed or kept in other text only here, and a source
 *  guard (callNames.guard.test) fails on a read of one anywhere else. The call row and the segments to be named are both
 *  required, so a caller cannot ask for a name without the lines it will print. */
type Named = { speaker_id: string; speaker_name: string };
type CallRow = {
  team_id?: unknown;
  participants?: ReadonlyArray<{ id: string; name: string }>;
  speakers?: ReadonlyArray<WireCallSpeaker & { user_id?: any }>;
};

export type CallNames = {
  /** Who said a line: its voice's assignment, then the name it was written with. */
  line(s: Named): string;
  /** A line's name as it was written (a client resolves a voice's assignment itself). */
  written(s: Named): string;
  /** Any other name this call holds (a label to be stored or sent). */
  text(name: string): string;
  /** The call's roster. */
  people(): { id: string; name: string }[];
  /** `transcripts.speakers` as clients read it (wireSpeakers: no by/at, one key order). */
  voices(): WireCallSpeaker[];
  /** The names of the teammates the speakers name. */
  roster: SpeakerRoster;
};

const ADDRESS = /[^\s@<>()\[\]{},;:"'`|\\/]+@[^\s@<>()\[\]{},;:"'`|\\/]+/g;
const holdsAt = (name: string | null | undefined): boolean => !!name && foldedText(name).includes("@");
const rosters = new WeakMap<object, Map<string, Set<string>>>();

/** The addresses of everyone on a team who hides theirs, once per request. */
async function teamHidden(ctx: any, teamId: unknown): Promise<Set<string>> {
  const key = String(teamId);
  let byTeam = rosters.get(ctx.db);
  if (!byTeam) rosters.set(ctx.db, (byTeam = new Map()));
  let found = byTeam.get(key);
  if (!found) {
    const members = await ctx.db.query("team_memberships").withIndex("by_team_id", (q: any) => q.eq("team_id", teamId)).collect();
    const people = await Promise.all(members.map((m: { user_id: unknown }) => ctx.db.get(m.user_id)));
    byTeam.set(key, (found = hiddenAddressesOf(people.filter(Boolean))));
  }
  return found;
}

/**
 * Who hides, decided once per read: the addresses (primary and alternates, lower case) of the people the call names by id
 * (its roster, its voices and its lines), of its team's members, and of any account that owns an address a name holds.
 * Only a call with a name that holds an @ pays for any of it. `eager` also reads the people the lines name by id when no
 * name holds one (a write, which gives a person who hides their own name).
 */
async function whoHides(ctx: any, t: CallRow, segments: ReadonlyArray<Named>, names: ReadonlyArray<string | null | undefined>, eager = false) {
  const addresses = new Set<string>();
  const hidingIds = new Set<string>();
  const spelled = new Set<string>();
  for (const name of names) if (name && holdsAt(name)) for (const a of foldedText(name).match(ADDRESS) ?? []) spelled.add(a.replace(/^[.]+|[.]+$/g, ""));
  if (!spelled.size && !eager) return { addresses, hidingIds };
  const ids = new Set<string>([
    ...(t.participants ?? []).map((p) => p.id),
    ...(t.speakers ?? []).flatMap((x) => (x.user_id ? [String(x.user_id)] : [])),
    ...segments.map((s) => s.speaker_id),
  ]);
  for (const id of ids) {
    const userId = ctx.db.normalizeId("users", id);
    const user = userId ? await ctx.db.get(userId) : null;
    if (!user || !emailHidden(user)) continue;
    hidingIds.add(id);
    for (const a of hiddenAddressesOf([user])) addresses.add(a);
  }
  if (spelled.size) {
    if (t.team_id) for (const a of await teamHidden(ctx, t.team_id)) addresses.add(a);
    for (const a of await hidingAddresses(ctx, spelled)) addresses.add(a.trim().toLowerCase());
  }
  return { addresses, hidingIds };
}

const masked = (hidden: ReadonlySet<string>) => (name: string): string => {
  if (!hidden.size || !holdsAt(name)) return name;
  const plain = foldedText(name);
  for (const a of hidden) if (plain.includes(a)) return NEUTRAL_TEAMMATE;
  return name;
};

/** The display names of the teammates a recording's speakers name. */
async function speakerRoster(ctx: any, speakers: ReadonlyArray<Pick<CallSpeaker, "user_id">> | undefined): Promise<SpeakerRoster> {
  const roster: Record<string, string> = {};
  for (const s of speakers ?? []) {
    if (!s.user_id || roster[s.user_id] !== undefined) continue;
    const u = await ctx.db.get(s.user_id);
    if (u?.name) roster[s.user_id] = u.name;
  }
  return roster;
}

/**
 * The names of one call as they are read, for these segments. A name that holds an address of anyone who hides theirs
 * reads as the neutral word, whole, whatever is around the address (brackets, other text, several addresses, any case,
 * an alternate address). A call that names nobody by address costs nothing.
 */
export async function callNames(ctx: any, t: CallRow, segments: ReadonlyArray<Named>): Promise<CallNames> {
  const speakers = t.speakers ?? [];
  const roster = await speakerRoster(ctx, speakers);
  const hidden = await whoHides(ctx, t, segments, [
    ...(t.participants ?? []).map((p) => p.name),
    ...speakers.map((x) => x.name),
    ...segments.map((s) => s.speaker_name),
    ...Object.values(roster),
  ]);
  const text = masked(hidden.addresses);
  const safeRoster: SpeakerRoster = Object.fromEntries((Object.entries(roster) as [string, string][]).map(([id, name]) => [id, text(name)]));
  return {
    text,
    written: (s) => text(s.speaker_name),
    roster: safeRoster,
    line: (s) => text(speakers.length ? resolveLineSpeaker(s, speakers, roster).name : s.speaker_name),
    people: () => (t.participants ?? []).map((p) => ({ ...p, name: text(p.name) })),
    voices: () => wireSpeakers(speakers).map((x) => (x.name === undefined ? x : { ...x, name: text(x.name) })),
  };
}

/** The name each line of these segments is stored under: as it was sent, except that a person who hides theirs and signs in
 *  to say it is stored under their own name for nobody in particular, and an address of anyone who hides theirs is never
 *  stored, under a person's id or a device's key alike. */
export async function namesToStore(ctx: any, t: CallRow, segments: ReadonlyArray<Named>): Promise<(s: Named) => string> {
  const { addresses, hidingIds } = await whoHides(ctx, t, segments, segments.map((s) => s.speaker_name), true);
  const text = masked(addresses);
  const own = new Map<string, string>();
  for (const id of hidingIds) {
    const userId = ctx.db.normalizeId("users", id);
    const user = userId ? await ctx.db.get(userId) : null;
    if (user) own.set(id, personNameFor(user, null));
  }
  return (s) => own.get(s.speaker_id) ?? text(s.speaker_name);
}
