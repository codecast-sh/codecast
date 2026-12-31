// The caller's side of a ring: the rows it puts on the face row while the
// invite is in flight, and the words for whoever could not be rung.
import { toast } from "sonner";
import { teamMembersOf } from "../activeTeam";
import { memberDisplayName } from "../liveEntities";
import { useInboxStore } from "../../store/inboxStore";
import { RING_STUB_MS, isRingStub, ringStubId, type RingStub } from "./ringStubs";

export type RingOutcome = {
  to_user: string;
  busy: boolean;
  cooldown: boolean;
  in_room?: boolean;
  refused?: string;
};

/** Put up (or withdraw) a stub ring per person in myCalls.outgoing while the
 *  invite is in flight (lib/calls/ringStubs). A person the server's own list
 *  already shows ringing gets no stub. A person with a stub gets it again
 *  with a fresh clock: startHuddle stubs at the press and ringInto stubs
 *  again once the join lands, and a join that outlived the first clock would
 *  otherwise leave the stub to expire inside the invite's round trip (the
 *  face reads online, then ringing again when the row lands). A withdrawal
 *  expires the stub's clock, and the list's merge drops it. */
export function ringStubs(roomKey: string, toUserIds: string[], on: boolean): void {
  const st = useInboxStore.getState();
  const cur = st.myCalls ?? { incoming: [], outgoing: [], membership: null };
  const outgoing: any[] = cur.outgoing ?? [];
  const now = Date.now();
  let next: any[];
  if (on) {
    const members = teamMembersOf(st);
    const listed = (id: string) =>
      outgoing.some((r) => !isRingStub(r) && String(r.to_user) === id && r.room_key === roomKey && (r.status ?? "ringing") === "ringing");
    // Already in the room, or calling me into it (a caller sits there first):
    // the server rings neither, so there is no ring to stand in for.
    const there = (id: string) =>
      (st.callOccupancy?.[roomKey] ?? []).some((m: any) => String(m.user_id) === id) ||
      (cur.incoming ?? []).some((r: any) => r.room_key === roomKey && String(r.from_user) === id);
    const stubs: RingStub[] = toUserIds.filter((id) => !listed(id) && !there(id)).map((id) => ({
      _id: ringStubId(roomKey, id),
      room_key: roomKey,
      to_user: id,
      to_name: memberDisplayName(members.find((m: any) => String(m._id) === id), "Teammate"),
      status: "ringing",
      created_at: now,
      until: now + RING_STUB_MS,
    }));
    if (!stubs.length) return;
    const ids = new Set(stubs.map((s) => s._id));
    next = [...outgoing.filter((r) => !ids.has(String(r._id))), ...stubs];
  } else {
    const ids = new Set(toUserIds.map((id) => ringStubId(roomKey, id)));
    if (!outgoing.some((r) => ids.has(String(r._id)))) return;
    next = outgoing.map((r) => (ids.has(String(r._id)) ? { ...r, until: 0 } : r));
  }
  st.syncTable("myCalls", { ...cur, outgoing: next });
}

// The outcomes worth a sentence. Busy rings quietly and shows as ringing;
// in_room needs no news (they are already here); cooldown and refused mean
// "not rung", which a caller who just promised to ring N people must hear.
export function reportRingOutcomes(results: RingOutcome[]): void {
  const members = teamMembersOf(useInboxStore.getState());
  const nameOf = (id: string) =>
    memberDisplayName(members.find((m: any) => String(m._id) === id), "A teammate");
  for (const r of results) {
    if (r.refused) toast.error(`${nameOf(r.to_user)} can't be rung`, { description: "They aren't on this huddle's team." });
    else if (r.cooldown) toast(`${nameOf(r.to_user)} declined a moment ago`, { description: "Try again in a minute." });
  }
}
