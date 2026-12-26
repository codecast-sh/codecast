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
import { couldSpellAddress, emailHidden, foldedText, hiddenAddressesOf, hidingAddresses, NEUTRAL_TEAMMATE, personNameFor, spellsAddress } from "./personNaming";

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
  /** The call's roster. */
  people(): { id: string; name: string }[];
  /** `transcripts.speakers` as clients read it (wireSpeakers: no by/at, one key order). */
  voices(): WireCallSpeaker[];
  /** The names of the teammates the speakers name. */
  roster: SpeakerRoster;
};

// An address as it is read in a name: the part before the @ may hold what an address holds (letters, digits, `._%+'-`), the
// domain letters, digits, hyphens and dots, so a mark around it (`**a@b.c**`, `a@b.c!`, `=a@b.c`, `_a@b.c_`) is not part of it.
const ADDRESS = /[\p{L}\p{N}._%+'-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
const holdsAt = (name: string | null | undefined): boolean => !!name && foldedText(name).includes("@");
const rosters = new WeakMap<object, Map<string, Set<string>>>();

/** The addresses a name spells, as an account would hold them: as matched, and without the marks an address may start with
 *  (`_a@b.c` is also `a@b.c`, markdown emphasis being what an underscore in front of a word usually is). */
const addressesIn = (name: string): string[] => (foldedText(name).match(ADDRESS) ?? []).flatMap((a) => [a, a.replace(/^[._%+'-]+/, "")]);

/** An address is in a text only where the text goes no further as an address: the letter, digit or joiner run in front of
 *  it is not part of a longer local part (`kelli@` is not `li@`, `x.li@` is not `li@`, `_li@` and `**li@` are), and it is not
 *  the start of a longer domain (`li@example.dev.au`, `li@example.devx`) while a full stop, a comma or a mark after it is. */
const BEFORE_RUN = /[\p{L}\p{N}][._%+'-]*$/u;
const AFTER_RUN = /^(?:[\p{L}\p{N}]|[.-][\p{L}\p{N}])/u;
const holdsAddress = (plain: string, address: string): boolean => {
  for (let at = plain.indexOf(address); at >= 0; at = plain.indexOf(address, at + 1)) {
    if (!BEFORE_RUN.test(plain.slice(0, at)) && !AFTER_RUN.test(plain.slice(at + address.length))) return true;
  }
  return false;
};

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

// Who a person is and whether an address belongs to an account that hides it, read once per request: a list of calls
// that name the same people and addresses reads each of them once, not once per call.
const people = new WeakMap<object, Map<string, Promise<any>>>();
const hiding = new WeakMap<object, Map<string, Promise<boolean>>>();
const memo = <T>(store: WeakMap<object, Map<string, Promise<T>>>, ctx: any, key: string, read: () => Promise<T>): Promise<T> => {
  let byKey = store.get(ctx.db);
  if (!byKey) store.set(ctx.db, (byKey = new Map()));
  let found = byKey.get(key);
  if (!found) byKey.set(key, (found = read()));
  return found;
};

type Pair = { id: string; name: string | null | undefined };

/**
 * Who hides, decided once per read. The person of a name is read when the name could spell their address (an @, or one
 * word that is no name) and, for a write, of each line. Only a name that holds an @ pays for more: the people the call
 * names by id (its roster, voices and lines), its team's members, and the account that owns each address a name holds, found
 * by its primary address as written or in lower case (an alternate address or a mixed-case primary of an account outside
 * the call has no index, so a name that is one is not found).
 */
async function whoHides(ctx: any, t: CallRow, segments: ReadonlyArray<Named>, pairs: ReadonlyArray<Pair>, ownLines = false) {
  const addresses = new Set<string>();
  const hiders = new Map<string, any>();
  const spelled = new Set<string>();
  for (const { name } of pairs) if (name && holdsAt(name)) for (const a of addressesIn(name)) spelled.add(a);
  const every = new Set<string>([
    ...(t.participants ?? []).map((p) => p.id),
    ...(t.speakers ?? []).flatMap((x) => (x.user_id ? [String(x.user_id)] : [])),
    ...segments.map((s) => s.speaker_id),
  ]);
  const needed = spelled.size ? every : new Set<string>([...pairs.filter((p) => couldSpellAddress(p.name)).map((p) => p.id), ...(ownLines ? segments.map((x) => x.speaker_id) : [])]);
  for (const id of needed) {
    const userId = ctx.db.normalizeId("users", id);
    const user = userId ? await memo(people, ctx, String(userId), () => ctx.db.get(userId)) : null;
    if (!user || !emailHidden(user)) continue;
    hiders.set(id, user);
    for (const a of hiddenAddressesOf([user])) addresses.add(a);
  }
  if (spelled.size) {
    if (t.team_id) for (const a of await teamHidden(ctx, t.team_id)) addresses.add(a);
    for (const a of spelled) if (await memo(hiding, ctx, a, async () => (await hidingAddresses(ctx, [a])).has(a))) addresses.add(a.trim().toLowerCase());
  }
  return { addresses, hiders };
}

/** A name that holds an address of anyone who hides theirs reads as the neutral word, whole; the name of a person known by
 *  id who hides theirs reads as their own when it spells an address of theirs (the part before the @ included). */
const reader = (hidden: { addresses: ReadonlySet<string>; hiders: ReadonlyMap<string, any> }) => (id: string | undefined, name: string): string => {
  const person = id ? hidden.hiders.get(id) : undefined;
  if (person && spellsAddress(person, name)) return personNameFor(person, null);
  if (!hidden.addresses.size || !holdsAt(name)) return name;
  const plain = foldedText(name);
  for (const a of hidden.addresses) if (holdsAddress(plain, a)) return NEUTRAL_TEAMMATE;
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
    ...(t.participants ?? []).map((p) => ({ id: p.id, name: p.name })),
    ...speakers.map((x) => ({ id: String(x.user_id ?? ""), name: x.name })),
    ...segments.map((s) => ({ id: s.speaker_id, name: s.speaker_name })),
    ...(Object.entries(roster) as [string, string][]).map(([id, name]) => ({ id, name })),
  ]);
  const read = reader(hidden);
  const safeRoster: SpeakerRoster = Object.fromEntries((Object.entries(roster) as [string, string][]).map(([id, name]) => [id, read(id, name)]));
  return {
    written: (s) => read(s.speaker_id, s.speaker_name),
    roster: safeRoster,
    line: (s) => {
      if (!speakers.length) return read(s.speaker_id, s.speaker_name);
      const said = resolveLineSpeaker(s, speakers, roster);
      return read(said.user_id ?? s.speaker_id, said.name);
    },
    people: () => (t.participants ?? []).map((p) => ({ ...p, name: read(p.id, p.name) })),
    voices: () => wireSpeakers(speakers).map((x) => (x.name === undefined ? x : { ...x, name: read(x.user_id ? String(x.user_id) : undefined, x.name) })),
  };
}

/** The name each line of these segments is stored under: as it was sent, except that a person who hides theirs and signs in
 *  to say it is stored under their own name for nobody in particular, and an address of anyone who hides theirs is never
 *  stored, under a person's id or a device's key alike. */
export async function namesToStore(ctx: any, t: CallRow, segments: ReadonlyArray<Named>): Promise<(s: Named) => string> {
  const hidden = await whoHides(ctx, t, segments, segments.map((s) => ({ id: s.speaker_id, name: s.speaker_name })), true);
  const read = reader({ addresses: hidden.addresses, hiders: new Map() });
  return (s) => {
    const person = hidden.hiders.get(s.speaker_id);
    return person ? personNameFor(person, null) : read(undefined, s.speaker_name);
  };
}
