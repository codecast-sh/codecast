// The role an escalation goes to first (convex escalateCore): the owner's one
// manager when that is a role with a standing session to hear it, and it does
// not hold the card already (a role that handed it up sends it on to the
// people above). Read from the open workspace's org tree; a card from another
// workspace gets the same answer from the server (decisionHandoff.handoffParty).
import type { OrgRole, OrgTree } from "../../components/org/orgTypes";

export function escalationRole(ownerId: string, tree: Pick<OrgTree, "people" | "roles"> | null | undefined, holderKey: string | null | undefined): OrgRole | null {
  const managers = tree?.people.find((p) => String(p.user_id) === ownerId)?.managers ?? [];
  const sole = managers.length === 1 && managers[0].kind === "role" ? managers[0].role_id : null;
  if (!sole || holderKey === `role:${sole}`) return null;
  return tree?.roles.find((r) => r._id === sole && r.status === "active" && !!r.standing) ?? null;
}
