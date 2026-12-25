import { isSessionDmKey, MAX_VOICE_WATCH_ROOMS } from "@codecast/shared/chat";
import type { ChatRailRow } from "../../store/chatSlice";

type WatchRow = Pick<ChatRailRow, "channel_id" | "sort_at" | "member_ids">;
type WatchChannel = { _id: string; kind?: string; dm_key?: string };

/** The DMs to watch for a live voice burst, sorted so the subscription's
 *  arguments hold still. The server watches MAX_VOICE_WATCH_ROOMS and drops the
 *  rest, and a rail can hold several times that, most of them sessions' own
 *  conversations. So the DM the walkie is in comes first (`inUse`: a voice
 *  still being spoken does not move its room's `sort_at`, so nothing else would
 *  hold its place), then people's DMs, then the newest lines. */
export function voiceWatchRooms(
  rail: WatchRow[] | undefined,
  channels: Record<string, WatchChannel | undefined> | undefined,
  inUse: (channel: WatchChannel, row: WatchRow) => boolean = () => false,
): string[] {
  const dms = (rail ?? []).flatMap((row) => {
    const channel = channels?.[row.channel_id];
    if (channel?.kind !== "dm") return [];
    const rank = inUse(channel, row) ? 0 : isSessionDmKey(channel.dm_key) ? 2 : 1;
    return [{ id: String(row.channel_id), rank, at: row.sort_at ?? 0 }];
  });
  dms.sort((a, b) => a.rank - b.rank || b.at - a.at);
  return [...new Set(dms.map((d) => d.id))].slice(0, MAX_VOICE_WATCH_ROOMS).sort();
}
