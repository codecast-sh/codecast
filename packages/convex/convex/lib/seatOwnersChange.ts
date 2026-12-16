import type { Id } from "../_generated/dataModel";
import { roleManagers } from "@codecast/shared/contracts/orgLead";
import { performSetRoleManagers } from "../orgRoles";
import { listSessionOwnerIds } from "../sessionOwners";
import type { ReparentSessionTarget } from "../sessionOwnership";
import { assertHumanOwner, resolveOwnerRef } from "./ownersChange";
import { userCanAdminRole } from "./orgAccess";

type Manager = { kind: "user"; user_id: Id<"users"> } | { kind: "role"; role_id: Id<"org_roles"> };

// A person owner added to or removed from a role's own session (the header's
// Add me, the owners menu, `cast own`/`cast disown`): the role gains or loses
// that person as a manager (org-people.md P3), and stampSeatOwners makes the
// session's owners every person among the managers, so the chart and the inbox
// cannot disagree. An added person joins the end of the list, so the line the
// chart draws stays; removing the first manager moves the line to the next one
// (performSetRoleManagers draws the role under the first). Replacing the
// owners wholesale, moving the seat, releasing it or taking it over stays
// refused: who the role reports to changes on the role (S28), and a seat is no
// hand. The write is the role's, so it takes an admin of the role
// (mayChangeSeatOwners). Returns the owners the change added and removed, and
// the session's row as it ended.
export async function changeSeatManagers(
  ctx: { db: any },
  authUserId: Id<"users">,
  conversation: any,
  target: Extract<ReparentSessionTarget, { kind: "user" } | { kind: "owners" }>,
  note: string | undefined,
): Promise<{ added: Id<"users">[]; removed: Id<"users">[]; row: any }> {
  const role = await ctx.db.get(conversation.standing_role_id);
  const handle = role?.handle ?? "the role";
  let addRefs: string[] = [];
  let removeRefs: string[] = [];
  if (target.kind === "user") {
    const refs = target.owners ?? (target.user_id ? [String(target.user_id)] : []);
    const mode = target.mode ?? (target.owners ? "set" : "add");
    if (mode === "set") throw new Error(`That is @${handle}'s own session: it belongs to whoever the role reports to. Add or remove an owner, or change who the role reports to (cast org reparent @${role?.handle ?? "<role>"} --to <person or @role>, or the role page).`);
    if (mode === "add") addRefs = refs; else removeRefs = refs;
  } else {
    const { add, remove, restore, ...rest } = target;
    const other = Object.entries(rest).filter(([k, v]) => k !== "kind" && v !== undefined);
    if (other.length > 0) throw new Error(`That is @${handle}'s own session: it follows the role, so it cannot be moved, released or taken over. Change who the role reports to on the role page.`);
    addRefs = [...(add ?? []), ...(restore ?? []).map((r) => r.user_id)];
    removeRefs = remove ?? [];
  }
  const resolve = async (refs: string[], human: boolean) => {
    const out: any[] = [];
    for (const ref of refs.map((r) => r.trim()).filter(Boolean)) {
      const user = await resolveOwnerRef(ctx, authUserId, conversation, ref);
      if (human) assertHumanOwner(user);
      out.push(user);
    }
    return out;
  };
  const managers = roleManagers(role ?? {}) as Manager[];
  const isUser = (p: Manager, id: unknown) => p.kind === "user" && String(p.user_id) === String(id);
  let next = [...managers];
  for (const u of await resolve(addRefs, true)) if (!next.some((p) => isUser(p, u._id))) next.push({ kind: "user", user_id: u._id });
  for (const u of await resolve(removeRefs, false)) next = next.filter((p) => !isUser(p, u._id));
  if (next.length === 0) throw new Error(`@${handle} needs someone to report to; add another person first`);
  const ownersBefore = (await listSessionOwnerIds(ctx, conversation._id)).map(String);
  if (next.length !== managers.length || next.some((p, i) => p !== managers[i])) {
    await performSetRoleManagers(ctx as any, authUserId, { role_id: String(role._id), managers: next, note });
  }
  const ownersAfter = (await listSessionOwnerIds(ctx, conversation._id)).map(String);
  return {
    added: ownersAfter.filter((id) => !ownersBefore.includes(id)) as Id<"users">[],
    removed: ownersBefore.filter((id) => !ownersAfter.includes(id)) as Id<"users">[],
    row: await ctx.db.get(conversation._id),
  };
}

// Whether this person may change a role's own session's owners: the owners are
// the role's managers, which only an admin of the role (or its host) may set.
// The owners read reports it as can_edit, so the menu offers no Add me or
// remove it would refuse.
export async function mayChangeSeatOwners(ctx: { db: any }, userId: Id<"users">, conversation: any): Promise<boolean> {
  const role = await ctx.db.get(conversation.standing_role_id);
  return !!role && (await userCanAdminRole(ctx, userId, role));
}
