// What rides a call room's data channel beside the media: teammates'
// pointers over a screen share (callCursors) and emoji reactions
// (callReactions). Whoever makes a Room binds them here, once, before it
// connects; each lets go of the room by itself when the room ends.

import type { Room } from "livekit-client";
import { bindCallCursors } from "./callCursors";
import { bindCallReactions } from "./callReactions";

export function bindRoomChannels(room: Room): void {
  bindCallCursors(room);
  bindCallReactions(room);
}
