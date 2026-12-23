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
import { emailHidden, hidingAddresses, NEUTRAL_TEAMMATE, personNameFor } from "./personNaming";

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

/** The display names of the teammates a recording's speakers name. */
export async function speakerRoster(ctx: any, speakers: ReadonlyArray<Pick<CallSpeaker, "user_id">> | undefined): Promise<SpeakerRoster> {
  const roster: Record<string, string> = {};
  for (const s of speakers ?? []) {
    if (!s.user_id || roster[s.user_id] !== undefined) continue;
    const u = await ctx.db.get(s.user_id);
    if (u?.name) roster[s.user_id] = u.name;
  }
  return roster;
}

const ADDRESS = /[^\s@]+@[^\s@]+/;

const addressy = (name: string | null | undefined): name is string => !!name && ADDRESS.test(name);

/** Who hides theirs now among the people a name is read for: by id (a signed-in speaker's), and by the address itself (a row
 *  an older client wrote under a device's key, which names no person). */
export type Hiders = { ids: ReadonlySet<string>; addresses: ReadonlySet<string> };

/** Of these (an id that is a user's, else a voice's or a guest's key, and a name), the ones whose name is an address of someone who
 *  hides it now. Nobody else is looked up: a name that is no address costs no read. */
export async function hidersAmong(ctx: any, who: Iterable<{ id?: string | null; name?: string | null }>): Promise<Hiders> {
  const ids = new Set<string>();
  const tried = new Set<string>();
  const spelled = new Set<string>();
  for (const { id, name } of who) {
    if (!addressy(name)) continue;
    spelled.add(name.match(ADDRESS)![0]);
    if (!id || tried.has(id)) continue;
    tried.add(id);
    const user = ctx.db.normalizeId("users", id);
    if (user && emailHidden(await ctx.db.get(user))) ids.add(id);
  }
  return { ids, addresses: await hidingAddresses(ctx, spelled) };
}

/** A speaker name as it is read: an address a client sent (`name || email` in an older one) reads as the neutral word while its person hides theirs, and as it was said otherwise. */
export const storedSpeakerName = (name: string, id: string | null | undefined, hiders: Hiders): string => {
  const spelled = name.match(ADDRESS)?.[0];
  return spelled && ((id && hiders.ids.has(id)) || hiders.addresses.has(spelled)) ? NEUTRAL_TEAMMATE : name;
};

/** A call's roster as it is read: a name stored as an address reads as the neutral word while its person hides theirs. */
export async function storedParticipants<P extends { id: string; name: string }>(ctx: any, participants: ReadonlyArray<P> | undefined): Promise<P[]> {
  const hiders = await hidersAmong(ctx, participants ?? []);
  return (participants ?? []).map((p) => ({ ...p, name: storedSpeakerName(p.name, p.id, hiders) }));
}

/** A transcript's segments' names as they are read, for these segments. */
export async function segmentNames(ctx: any, segments: ReadonlyArray<{ speaker_id: string; speaker_name: string }>): Promise<(s: { speaker_id: string; speaker_name: string }) => string> {
  const hiders = await hidersAmong(ctx, segments.map((s) => ({ id: s.speaker_id, name: s.speaker_name })));
  return (s) => storedSpeakerName(s.speaker_name, s.speaker_id, hiders);
}

/** Who a signed-in speaker is, as the server names them for no viewer: their name, their GitHub username, else the neutral word. A client's own word for them is not used. */
export async function ownSpeakerNames(ctx: any, segments: ReadonlyArray<{ speaker_id: string }>): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (const { speaker_id } of segments) {
    if (names.has(speaker_id)) continue;
    const id = ctx.db.normalizeId("users", speaker_id);
    const user = id ? await ctx.db.get(id) : null;
    if (user) names.set(speaker_id, personNameFor(user, null));
  }
  return names;
}

/**
 * A reader for one transcript's line names: `name(segment)` is who said it,
 * through resolveLineSpeaker. Every server path that prints a line (the CLI,
 * excerpts, search, route delivery, the summary prompt) names it through this,
 * so an assignment shows everywhere at once. A call with no speakers (every
 * huddle, every recording not yet diarized) pays nothing.
 */
export async function lineSpeakerNames(
  ctx: any,
  t: { participants?: ReadonlyArray<{ id: string; name: string }>; speakers?: ReadonlyArray<WireCallSpeaker & { user_id?: any }> },
): Promise<(s: { speaker_id: string; speaker_name: string }) => string> {
  const speakers = t.speakers;
  // The cast the call knows: its participants and the people its voices are assigned to.
  const hiders = await hidersAmong(ctx, [...(t.participants ?? []), ...(speakers ?? []).map((x) => ({ id: x.user_id ? String(x.user_id) : undefined, name: x.name }))]);
  if (!speakers?.length) return (s) => storedSpeakerName(s.speaker_name, s.speaker_id, hiders);
  const roster = await speakerRoster(ctx, speakers);
  return (s) => {
    const who = resolveLineSpeaker(s, speakers, roster);
    return storedSpeakerName(who.name, who.user_id ?? s.speaker_id, hiders);
  };
}

/** `transcripts.speakers` as clients read it (wireSpeakers: no by/at, one key order). */
export function speakersForClient(t: { speakers?: ReadonlyArray<WireCallSpeaker> }): WireCallSpeaker[] {
  return wireSpeakers(t.speakers);
}
