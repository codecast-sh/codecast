// THE VIEWER'S OWN SEAT, and whether this machine is the one holding it.
//
// The server keeps one seat per person and room (call_members), whichever of
// their devices sits in it, and the media knows a person by one identity. So
// the roster's word that I am in a room says nothing about THIS machine: the
// seat may be a window here (the voice host), or my other computer or phone.
// Drawn as mine when it is not, it is a call card whose camera and microphone
// act on nothing and whose End takes the seat from the device in the room.
import type { FaceRowInput, FaceSeat } from "./faceRow";
import { idOf } from "./faceRowSigs";
import { CALL_HEARTBEAT_MS, CALL_MEMBER_STALE_MS } from "@codecast/shared/contracts";
import { getDesktopWindowRole, hasCallPanel, isDesktop } from "../desktop";

/** A hang up holds for as long as the server could still list our seat: its
 *  lease, and the sweep that clears it, when the leave itself never lands. */
const LEFT_HOLD_MS = CALL_MEMBER_STALE_MS + CALL_HEARTBEAT_MS;

/** The input as of the press: the room this window just hung up on holds no
 *  seat of ours and no ring of ours, whatever the next push still says. The
 *  server drops both on the leave; this reads them dropped from the press. */
export function withoutLeftRoom(input: FaceRowInput): FaceRowInput {
  const left = input.call.left;
  const me = input.viewer?.id;
  if (!left || !me || input.now - left.at >= LEFT_HOLD_MS) return input;
  const key = left.roomKey;
  // Back in it (a rejoin, a fresh ring to the same person): the press is over.
  if (input.walkie.liveRoom?.key === key || (input.call.phase !== "idle" && input.call.roomKey === key)) return input;
  const seated = (seats: FaceSeat[]) => seats.some((m) => idOf(m.user_id) === me);
  const unseat = (seats: FaceSeat[]) => seats.filter((m) => idOf(m.user_id) !== me);
  const stale =
    input.rings.outgoing.some((r) => r.room_key === key) ||
    seated(input.occupancy[key] ?? []) ||
    input.liveRooms.some((r) => r.room_key === key && seated(r.members));
  if (!stale) return input;
  return {
    ...input,
    occupancy: input.occupancy[key] ? { ...input.occupancy, [key]: unseat(input.occupancy[key]) } : input.occupancy,
    liveRooms: input.liveRooms.map((r) => (r.room_key === key ? { ...r, members: unseat(r.members) } : r)),
    rings: { ...input.rings, outgoing: input.rings.outgoing.filter((r) => r.room_key !== key) },
  };
}

/** The room the live rooms list seats me in, by whichever device. */
export function mySeatedRoom(input: FaceRowInput): string | null {
  return seatedRoomOf(input.liveRooms, input.viewer?.id ?? "");
}

/**
 * Whether my seat in `room`, with no call in this window's plane, is one this
 * machine holds. Another device's seat drawn as mine is a call card whose
 * camera and microphone act on nothing here and whose End takes the seat
 * away from the device actually in the room.
 */
export function seatIsHere(input: FaceRowInput, room: string): boolean {
  if (input.call.onOtherDevice?.roomKey === room) return false;
  return input.seatHeldHere !== false;
}

/** `seatHeldHere`, read from the shell: a browser cannot tell its other tabs
 *  from another device, a desktop knows whether any window holds a call. */
export function machineMayHoldSeat(): boolean {
  return !isDesktop() || getDesktopWindowRole().anyInCall || hasCallPanel();
}

export function seatedRoomOf(liveRooms: { room_key: string; members: FaceSeat[] }[], me: string): string | null {
  if (!me) return null;
  return liveRooms.find((r) => r.members.some((m) => idOf(m.user_id) === me))?.room_key ?? null;
}
