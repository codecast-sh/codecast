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
import { NEUTRAL_TEAMMATE, personNameFor } from "./personNaming";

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

/** A speaker name as it is stored and read: an address a client sent (`name || email` in an older one) becomes the neutral word. */
export const storedSpeakerName = (name: string): string => (ADDRESS.test(name) ? NEUTRAL_TEAMMATE : name);

/** A call's roster as it is read: a name stored as an address (an older client sent one) reads as the neutral word. */
export const storedParticipants = <P extends { name: string }>(participants: ReadonlyArray<P> | undefined): P[] => (participants ?? []).map((p) => ({ ...p, name: storedSpeakerName(p.name) }));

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
  t: { speakers?: ReadonlyArray<WireCallSpeaker & { user_id?: any }> },
): Promise<(s: { speaker_id: string; speaker_name: string }) => string> {
  const speakers = t.speakers;
  if (!speakers?.length) return (s) => storedSpeakerName(s.speaker_name);
  const roster = await speakerRoster(ctx, speakers);
  return (s) => storedSpeakerName(resolveLineSpeaker(s, speakers, roster).name);
}

/** `transcripts.speakers` as clients read it (wireSpeakers: no by/at, one key order). */
export function speakersForClient(t: { speakers?: ReadonlyArray<WireCallSpeaker> }): WireCallSpeaker[] {
  return wireSpeakers(t.speakers);
}
