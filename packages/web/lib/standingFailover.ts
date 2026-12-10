// Which role's standing session a failover moved, by conversation id. The
// fact's one home is the role row on the org tree (`failover`, written by
// convex roleFailover.ts); the inbox row and the conversation header read it
// from there, so the line, Move back and Keep here settle it everywhere at once.
import type { OrgRole, OrgTree } from "../components/org/orgTypes";

const _byConversation = new WeakMap<object, Map<string, OrgRole>>();

/** The active role whose standing session is `conversationId` and was moved
 *  by failover (failover.to set), or null. Memoized per roles array, so a
 *  row's store dep returns the same object until the tree changes. */
export function movedStandingRoleOf(tree: Pick<OrgTree, "roles"> | null | undefined, conversationId: string | null | undefined): OrgRole | null {
  if (!tree || !conversationId) return null;
  let byConv = _byConversation.get(tree.roles);
  if (!byConv) {
    byConv = new Map();
    for (const r of tree.roles) {
      const conv = r.standing?.conversation_id;
      if (conv && r.status === "active" && r.failover?.to) byConv.set(String(conv), r);
    }
    _byConversation.set(tree.roles, byConv);
  }
  return byConv.get(String(conversationId)) ?? null;
}

/** Where a role's workspace lists the machines its sessions may run on: the
 *  settings Machines page, at the person's own machines for a personal role
 *  and at the team's shared machines for a team role. */
export function workspaceMachinesHref(role: Pick<OrgRole, "scope_type" | "team_id">): string {
  return role.scope_type === "team" && role.team_id ? `/settings/devices?machines=team:${role.team_id}` : "/settings/devices?machines=personal";
}
