// A room's thread rows and what arrived unread: the phone's side of the web's
// useRoomThreadUnread (same seen-store, lib/calls/roomThreadSeen), without its
// window focus listeners. `open` is the caller drawing the thread itself: its
// rows are seen as they land and the room is watched, so nothing counts for
// it. `arrived` is the newest agent answer that landed while this hook
// watched the room (never the backlog it found), so an answer still reaches
// people watching faces with the thread open.
import { useRef } from 'react';
import { api } from '@codecast/convex/convex/_generated/api';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useWatchEffect } from '@codecast/web/hooks/useWatchEffect';
import { isArrival, markRoomThreadSeen, setRoomThreadWatching, unreadArrivals, useRoomThreadSeen } from '@codecast/web/lib/calls/roomThreadSeen';
import type { ThreadRow } from '@codecast/web/components/calls/roomThreadModel';

export function useCallThreadUnread(
  roomKey: string | null,
  open = false,
): { rows: ThreadRow[] | null | undefined; unread: number; latest: ThreadRow | null; arrived: ThreadRow | null } {
  const rows = useQueryNoThrow(api.callChat.list, roomKey ? { room_key: roomKey } : 'skip').data as ThreadRow[] | null | undefined;
  const seen = useRoomThreadSeen(roomKey);
  const newestAt = rows?.[rows.length - 1]?.at ?? 0;
  const base = useRef<{ roomKey: string; at: number } | null>(null);
  if (roomKey && rows && base.current?.roomKey !== roomKey) base.current = { roomKey, at: newestAt };
  const since = base.current && base.current.roomKey === roomKey ? base.current.at : Infinity;
  const arrived = rows ? ([...rows].reverse().find((r) => r.agent && r.at > since && isArrival(r)) ?? null) : null;

  useWatchEffect(() => {
    if (roomKey && rows) markRoomThreadSeen(roomKey, rows, open);
  }, [roomKey, rows, open, newestAt]);
  useWatchEffect(() => {
    if (!roomKey || !open) return;
    setRoomThreadWatching(roomKey, true);
    return () => setRoomThreadWatching(roomKey, false);
  }, [roomKey, open]);

  const fresh = open ? [] : unreadArrivals(rows, seen);
  return { rows, unread: fresh.length, latest: fresh[fresh.length - 1] ?? null, arrived };
}
