// The speaker names a speech pass may write (transcripts.writeSpeechPass),
// read again against consent at the write.

import type { Doc } from "../_generated/dataModel";
import { isTeamMember } from "../privacy";

type SpeakerRow = NonNullable<Doc<"transcripts">["speakers"]>[number];
type PassTranscript = Pick<Doc<"transcripts">, "started_by" | "team_id">;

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
