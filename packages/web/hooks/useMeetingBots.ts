// The meeting bots the viewer sent (convex meetingBots.listMine), store-fed:
// the feeder files every answer in `meetingBots`, and the calls page's
// meeting link field reads the store. Per view, so it never gates on the
// sync host: it mounts only while the calls page shows the field.
import { useCallback } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useSyncCollection } from "./useSyncCollection";
import { useCollectionRows } from "./useCollectionRows";
import { useCoarseNow } from "./useCoarseNow";
import { MEETING_BOTS_FEED_LIMIT, botsCountedToday } from "@codecast/shared/contracts/meetingLinks";
import { MEETING_BOT_FINAL, type MeetingBot } from "../store/meetingBotsSlice";

/** How long a bot that ended, failed or was removed stays listed, so a refusal is seen. */
const FINAL_SHOWN_MS = 60 * 60_000;

const botSig = (b: MeetingBot) => `${b.status}|${b.status_words ?? ""}|${b.transcript_id ?? ""}|${b.platform_name}|${b.meet_id}|${b.join_at ?? ""}`;
const newestFirst = (a: MeetingBot, b: MeetingBot) => b.created_at - a.created_at;

/** Feeds the store and returns the bots still going, plus the ones that
 *  stopped in the last hour, newest first. */
export function useMeetingBots(): MeetingBot[] {
  useSyncCollection("meetingBots", api.meetingBots.listMine, { limit: MEETING_BOTS_FEED_LIMIT });
  const now = useCoarseNow(60_000);
  const where = useCallback(
    (b: MeetingBot) => !MEETING_BOT_FINAL.has(b.status) || now - b.updated_at < FINAL_SHOWN_MS,
    [now],
  );
  return useCollectionRows<MeetingBot>("meetingBots", { where, sig: botSig, sort: newestFirst });
}

const capSig = (b: MeetingBot) => `${b.status}|${b.created_at}`;

/** The Send bot review's count of bots sent today, by the server's rule,
 *  from the store the field feeds (MEETING_BOTS_FEED_LIMIT newest bots, so a
 *  failed bot does not push a counted one out). The server's refusal holds
 *  the cap whatever this reads. */
export function useMeetingBotsSentToday(): number {
  const now = useCoarseNow(60_000);
  return botsCountedToday(useCollectionRows<MeetingBot>("meetingBots", { sig: capSig }), now);
}
