// The person and role rows of a palette pick (e.g. "Add to the call"): the
// one people and roles list every assignee picker shares, less the caller's
// exclusions. A role is offered only when it has a standing agent, and its
// row's id is that agent's session.
import { useMemo } from "react";
import { pickWhoRows, type PalettePick, type PickWhoRow } from "../lib/palettePick";
import { useInboxStore } from "../store/inboxStore";
import { useOutgoingRings } from "./useCallRoom";
import { useOrgRoles } from "./useOrgRoles";
import { useRolesAndPeopleOptions, type AssigneeOption } from "./useRolesAndPeopleOptions";
import type { RosterIdentity } from "./useTeamRoster";

export type PickWho = PickWhoRow<AssigneeOption> & { ringing: boolean };
const NONE: PickWho[] = [];

/** With `pick.roomKey` (a call), who is in it and who is being rung are read
 *  live: a person who answers while the list is open leaves it, and one still
 *  ringing says so for as long as the ring lasts. */
export function usePickWhoRows(pick: PalettePick | undefined, open: boolean, query: string, members: readonly RosterIdentity[]): PickWho[] {
  const { roles: orgRoles } = useOrgRoles();
  const { people, roles } = useRolesAndPeopleOptions(members);
  const roomKey = pick?.roomKey ?? null;
  const { ringing } = useOutgoingRings(roomKey);
  const seatedSig = useInboxStore((s) => (roomKey ? (s.callOccupancy[roomKey] ?? []).map((m: any) => String(m.user_id)).join(",") : ""));
  return useMemo(() => {
    const person = !!pick?.kinds.includes("person");
    const role = !!pick?.kinds.includes("role");
    if (!open || (!person && !role)) return NONE;
    const viewerId = String((useInboxStore.getState() as any).currentUser?._id ?? "");
    const rung = new Set(ringing.map((r) => r.user_id));
    return pickWhoRows({
      people: person ? people : null,
      roles: role ? roles : null,
      standing: new Map(orgRoles.map((r) => [String(r._id), r.standing?.conversation_id])),
      skip: new Set([viewerId, ...(pick?.exclude ?? []), ...seatedSig.split(",")]),
      query,
    }).map((r) => ({ ...r, ringing: rung.has(r.id) }));
  }, [open, query, pick, people, roles, orgRoles, ringing, seatedSig]);
}
