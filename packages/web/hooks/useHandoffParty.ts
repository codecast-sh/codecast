// Whom a decision card can be handed to: the people and roles of the card's own
// team, which need not be the workspace open in this window (cards from every
// workspace reach the viewer's queue, and passCore refuses anyone outside the
// card's team). A card from the open workspace reads the roster, roles and org
// tree the store already holds for it. A card from another one reads its
// team's roles from `viewerRoles` (every workspace's) and its people and
// escalation targets from `decisionHandoffParties`, fed here while the card's
// pass control is mounted.
import { useMemo } from "react";
import { api } from "@codecast/convex/convex/_generated/api";
import { rosterEscalationTargets, useInboxStore } from "../store/inboxStore";
import { windowOrgTree } from "../store/orgSlice";
import { isForeignCard, teamMembersOf } from "../lib/activeTeam";
import { rolesAndPeopleOptions, type AssigneeOption } from "../lib/assigneeOptions";
import { useTeamRosterIdentity } from "./useTeamRoster";
import { useOrgRoles } from "./useOrgRoles";
import { entityIdArgs, useSyncCollection } from "./useSyncCollection";

type DecisionLike = { team_id?: string | null; holder_key?: string | null } | undefined;
const decisionOf = (s: any, id: string): DecisionLike => s.sessionDecisions[id] ?? s.decisionDetails[id]?.decision;
const feedOpts = { select: handoffPartyRows };

/** handoffParty answers one object (null when it refuses the caller); syncTable takes rows. */
export function handoffPartyRows(party: unknown): unknown[] | null {
  return party ? [party] : null;
}

export function useHandoffParty(decisionId: string): { people: AssigneeOption[]; roles: AssigneeOption[]; escalateTo: string[] } {
  const foreign = useInboxStore((s) => isForeignCard(s, decisionId));
  const team = useInboxStore((s) => String(decisionOf(s, decisionId)?.team_id ?? ""));
  useSyncCollection("decisionHandoffParties", api.decisionHandoff.handoffParty, foreign ? entityIdArgs("decision_id", decisionId) : "skip", feedOpts);

  // This workspace's card: what the store holds for the open workspace.
  const roster = useTeamRosterIdentity();
  const { roles: orgRoles } = useOrgRoles();
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : undefined));
  const holderKey = useInboxStore((s) => decisionOf(s, decisionId)?.holder_key ?? undefined);
  const orgTree = useInboxStore((s) => windowOrgTree(s));
  const members = useInboxStore(teamMembersOf);

  // Another workspace's card: its team's roles and the fed party.
  const party = useInboxStore((s) => (foreign ? s.decisionHandoffParties[decisionId] : undefined));
  const viewerRoles = useInboxStore((s) => s.viewerRoles);

  return useMemo(() => {
    if (!foreign) {
      const { people, roles } = rolesAndPeopleOptions(roster, orgRoles);
      const owner = holderKey?.startsWith("user:") ? holderKey.slice(5) : String(meId ?? "");
      // The owner's one manager is a role with a standing session to hear it,
      // not already holding it: escalateCore (and the escalateDecision paint) pass it there first.
      const managers = orgTree?.people.find((p) => String(p.user_id) === owner)?.managers ?? [];
      const sole = managers.length === 1 && managers[0].kind === "role" ? managers[0].role_id : null;
      const role = sole && holderKey !== `role:${sole}` ? orgTree?.roles.find((r) => r._id === sole && r.status === "active" && !!r.standing) : undefined;
      if (role) return { people, roles, escalateTo: [`${role.name} @${role.handle}`] };
      const ids = rosterEscalationTargets(owner, orgTree, members, meId);
      return { people, roles, escalateTo: ids.map((id) => people.find((p) => p.key === id)?.label ?? "a teammate") };
    }
    const teamRoles = Object.values(viewerRoles ?? {}).filter((r: any) => String(r.team_id ?? "") === team);
    const { people, roles } = rolesAndPeopleOptions(party?.people ?? [], teamRoles as any);
    // The server answered with the same rule (handoffPartyCore).
    if (party?.escalate_role) return { people, roles, escalateTo: [`${party.escalate_role.name} @${party.escalate_role.handle}`] };
    return { people, roles, escalateTo: (party?.escalate_to ?? []).map((id: string) => people.find((p) => p.key === id)?.label ?? "a teammate") };
  }, [foreign, roster, orgRoles, holderKey, meId, orgTree, members, viewerRoles, team, party]);
}
