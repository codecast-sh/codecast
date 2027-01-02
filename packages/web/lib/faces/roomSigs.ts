// The signatures of who is in which huddle, apart from faceRowSigs.ts: the phone's roster feeder reads them
// (hooks/useSyncTeamMembers), and that file reaches the web's calling code, which the phone cannot load.

/** A seat (calls.getRoomOccupancy / getLiveRooms members). */
export type FaceSeat = {
  user_id: unknown;
  muted?: boolean;
  camera?: boolean;
  walkie_joined_at?: number;
};

export type FaceLiveRoom = {
  room_key: string;
  seat?: "call" | "walkie";
  members: FaceSeat[];
  /** Guests let in on a link (calls.getLiveRooms `guests`): no seat, no
   *  roster row, a LiveKit identity (`guest:<id>`) and the name they typed. */
  guests?: { identity: string; name: string; joined_at?: number }[];
  /** Started private (calls.getLiveRooms `private`). */
  private?: boolean;
};

export function idOf(v: unknown): string {
  return v == null ? "" : String(v);
}

export function seatSig(seats: FaceSeat[] | undefined): string {
  let s = "";
  for (const m of seats ?? []) s += `${idOf(m.user_id)}:${m.muted ? 1 : 0}:${m.camera ? 1 : 0}:${m.walkie_joined_at ?? ""},`;
  return s;
}

export function liveRoomsSig(rooms: FaceLiveRoom[] | undefined): string {
  let s = "";
  for (const r of rooms ?? []) {
    s += `${r.room_key}|${r.seat ?? ""}|${r.private ? 1 : 0}|${seatSig(r.members)}|${(r.guests ?? []).map((g) => `${g.identity}:${g.name}`).join(",")}\n`;
  }
  return s;
}
