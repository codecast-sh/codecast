// Who is in a room, and whether this window actually knows.
//
// "Nobody is in there" and "I have not heard" used to be one value, an absent
// key in `callOccupancy`, so a window whose connection had dropped offered to
// START a huddle in a channel where one was running (ct-116786). A room is
// empty only when the feed has answered and the connection it arrives on is
// caught up; otherwise it is unknown, and no surface offers a new call.
import type { ConnectionState } from "convex/browser";
import { useInboxStore } from "../../store/inboxStore";

export type RoomPresence = "live" | "empty" | "unknown";

/** Outlasts the ordinary reconnect, so a blip never dims a button. */
export const CALL_FEED_LOST_GRACE_MS = 5_000;

const NOBODY: any[] = [];

/** The people seated in a room as last heard: the occupancy feed's roster, or
 *  the live rooms list for a room this window has not asked about yet. */
export function roomRoster(st: any, roomKey: string): any[] {
  const seated = st.callOccupancy?.[roomKey];
  if (seated?.length) return seated;
  return st.liveRooms?.find((r: any) => r.room_key === roomKey)?.members ?? NOBODY;
}

export function roomPresence(st: any, roomKey: string): RoomPresence {
  if (roomRoster(st, roomKey).length > 0) return "live";
  return st.callFeed?.answered && st.callFeed.caughtUp ? "empty" : "unknown";
}

/** Has the client heard back since its last reconnect? `connectionRetries`
 *  returns to 0 only once every query has been answered again, which an open
 *  socket alone does not say. */
const isCaughtUp = (s: ConnectionState) => s.isWebSocketConnected && !s.connectionRetries;

/** Keep `callFeed.caughtUp` true to the connection; call the result to stop. */
export function watchCallFeed(client: {
  connectionState: () => ConnectionState;
  subscribeToConnectionState: (cb: (s: ConnectionState) => void) => () => void;
}): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const write = (caughtUp: boolean) => {
    const st = useInboxStore.getState();
    if (st.callFeed.caughtUp !== caughtUp) st.setCallFeed({ caughtUp });
  };
  const read = (s: ConnectionState) => {
    if (isCaughtUp(s)) {
      if (timer) clearTimeout(timer);
      timer = null;
      write(true);
    } else {
      timer ??= setTimeout(() => {
        timer = null;
        write(false);
      }, CALL_FEED_LOST_GRACE_MS);
    }
  };
  read(client.connectionState());
  const stop = client.subscribeToConnectionState(read);
  return () => {
    stop();
    if (timer) clearTimeout(timer);
  };
}
