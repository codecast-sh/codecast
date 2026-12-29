// WHO SITS IN A ROOM, and which rings that seat answers.
import type { FaceRowInput, FaceSeat } from "./faceRow";
import { idOf } from "./faceRowSigs";

/** Every seat the model knows in a room: the occupancy feed's, then whoever
 *  only the live rooms list has. The two feeds push apart, so occupancy can
 *  hold my own seat alone while the list already has both of us. */
export function seatsIn(input: FaceRowInput, roomKey: string | null): FaceSeat[] {
  if (!roomKey) return [];
  const seated = input.occupancy[roomKey] ?? [];
  const listed = input.liveRooms.find((r) => r.room_key === roomKey)?.members ?? [];
  const known = new Set(seated.map((s) => idOf(s.user_id)));
  const missing = listed.filter((s) => !known.has(idOf(s.user_id)));
  return missing.length ? [...seated, ...missing] : seated;
}

/** A ring into the call the viewer is already in is answered: being seated
 *  is the answer, whichever path seated them, and the server settles the
 *  invite on the seat (calls.answerRingsInto). Until its push lands the ring
 *  reads answered here, so the live card is never covered by "X is calling".
 *  A burst the viewer is only listening to is not that call: a ring into it
 *  still asks whether to make it one.
 *
 *  A ring out is answered the same way once the person sits in the room it is
 *  for. Two people who call each other at once are both seated while each
 *  still lists a ring to the other, and the card must read the call. */
export function withoutAnsweredRings(input: FaceRowInput, room: string | null, mode: string | null): FaceRowInput {
  const { incoming, outgoing } = input.rings;
  const inCall = !!room && mode === "call";
  const answeredByMe = (r: { room_key: string }) => inCall && r.room_key === room;
  const answeredByThem = (r: { room_key: string; to_user: unknown }) => sitsIn(input, idOf(r.to_user), r.room_key);
  if (!incoming.some(answeredByMe) && !outgoing.some(answeredByThem)) return input;
  return {
    ...input,
    rings: { incoming: incoming.filter((r) => !answeredByMe(r)), outgoing: outgoing.filter((r) => !answeredByThem(r)) },
  };
}

/** Whether a person is in a room by any of three reports: the occupancy feed,
 *  the live rooms list, or their own roster row naming it. */
function sitsIn(input: FaceRowInput, id: string, roomKey: string): boolean {
  if (seatsIn(input, roomKey).some((s) => idOf(s.user_id) === id)) return true;
  return input.roster.some((m) => idOf(m._id) === id && !!m.in_room_key && String(m.in_room_key) === roomKey);
}
