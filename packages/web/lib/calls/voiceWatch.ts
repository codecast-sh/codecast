import { isSessionDmKey, MAX_VOICE_WATCH_ROOMS } from "@codecast/shared/chat";
import type { ChatRailRow } from "../../store/chatSlice";

/** The DMs to watch for a live voice burst, sorted so the subscription's
 *  arguments hold still. The server watches MAX_VOICE_WATCH_ROOMS and drops the
 *  rest, and a rail can hold several times that, most of them sessions' own
 *  conversations. So people's DMs come first, then the newest lines. */
export function voiceWatchRooms(
  rail: Pick<ChatRailRow, "channel_id" | "sort_at">[] | undefined,
  channels: Record<string, { kind?: string; dm_key?: string } | undefined> | undefined,
): string[] {
  const dms = (rail ?? []).flatMap((row) => {
    const channel = channels?.[row.channel_id];
    return channel?.kind === "dm"
      ? [{ id: String(row.channel_id), session: isSessionDmKey(channel.dm_key), at: row.sort_at ?? 0 }]
      : [];
  });
  dms.sort((a, b) => Number(a.session) - Number(b.session) || b.at - a.at);
  return [...new Set(dms.map((d) => d.id))].slice(0, MAX_VOICE_WATCH_ROOMS).sort();
}
