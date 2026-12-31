// The speaker names a speech pass may write (transcripts.writeSpeechPass),
// read again against consent at the write.

import type { Doc, Id } from "../_generated/dataModel";
import { isTeamMember } from "../privacy";
import { huddleMemberIds } from "./slackHuddles";

type SpeakerRow = NonNullable<Doc<"transcripts">["speakers"]>[number];
type PassTranscript = Pick<Doc<"transcripts">, "started_by" | "team_id" | "recorded_people" | "rec_shared">;

/** A suggestion stands only for a person who still has recognition on and is
 *  still on the team. The recorder's own voice, known from the microphone it
 *  came through ("track"), learns nothing from the voice and needs no
 *  recognition, and only the recording's own creator can be named that way. */
export async function vetSpeakers(ctx: any, t: PassTranscript, speakers: ReadonlyArray<SpeakerRow>): Promise<SpeakerRow[]> {
  const out: SpeakerRow[] = [];
  for (const sp of speakers) {
    const user = sp.user_id ? await ctx.db.get(sp.user_id) : null;
    const allowed =
      sp.source === "track"
        ? !!user && String(sp.user_id) === String(t.started_by)
        : !!user && user.voice_id_enabled === true && (await isTeamMember(ctx, sp.user_id!, t.team_id));
    out.push(sp.user_id && !allowed ? { key: sp.key, source: sp.source } : sp);
  }
  return out;
}

/** Teammates a vetted voice match named, not yet readers: they may read the
 *  recording (sd-7532), the door canReadRoomlessCall opens for
 *  recorded_people. Someone with recognition off was never named, so is
 *  never added. */
export function voiceReaders(t: PassTranscript, vetted: ReadonlyArray<SpeakerRow>): Id<"users">[] {
  // rec_shared false is the recorder's own "Only you" (transcripts.setRecordingScope).
  if (t.rec_shared === false) return [];
  const have = new Set([String(t.started_by), ...(t.recorded_people ?? []).map(String)]);
  const out: Id<"users">[] = [];
  for (const sp of vetted) {
    if (sp.source !== "voice" || !sp.user_id || have.has(String(sp.user_id))) continue;
    have.add(String(sp.user_id));
    out.push(sp.user_id);
  }
  return out;
}

/** After a person corrects who a voice is: a teammate the voice named before
 *  (a match, or a match someone confirmed), whom no voice names any more and
 *  who was not in the recording's Slack huddle, loses the reading the match
 *  gave them. The new readers, or null when nothing changes. */
export async function readersAfterCorrection(
  ctx: any,
  t: Pick<Doc<"transcripts">, "recorded_people" | "slack_huddle_id" | "speakers">,
  next: ReadonlyArray<SpeakerRow>,
): Promise<Id<"users">[] | null> {
  const named = new Set(next.filter((sp) => sp.user_id).map((sp) => String(sp.user_id)));
  const unnamed = new Set((t.speakers ?? []).filter((sp) => sp.user_id && !named.has(String(sp.user_id))).map((sp) => String(sp.user_id)));
  const readers = t.recorded_people ?? [];
  if (!unnamed.size || !readers.some((id) => unnamed.has(String(id)))) return null;
  const huddle = await huddleMemberIds(ctx, t);
  return readers.filter((id) => !unnamed.has(String(id)) || huddle.has(String(id)));
}

