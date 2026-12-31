// Vault access writes behind dispatch (convex/dispatch.ts spreads these into
// SIDE_EFFECTS): who can use a secret, its asks and gives, and the team's
// groups (vaultAccess.ts). Person-only writes: a refusal throws and the client
// takes its paint back. `grant` is the passkey grant a widening or an admin's
// override spends. No Convex functions here, so dispatch imports it without a cycle.
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { isServerId, liveSecretWrite, opsRowId, refuseOnError, type HandlerCtx } from "./dispatchHelpers";

export const VAULT_SIDE_EFFECTS: Record<string, (ctx: HandlerCtx, userId: Id<"users">, args: any) => Promise<any>> = {
  setSecretAccess: async (ctx, userId, [id, access, _summary, grant]: [string, any, unknown, string?]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.vaultAccess.setAccess, { ref: id, access, grant })),
  declineSecretAsk: async (ctx, userId, [id, user]: [string, string]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.vaultAccess.declineAsk, { ref: id, user_id: user })),
  endSecretGive: async (ctx, userId, [id, conversationId]: [string, string]) =>
    liveSecretWrite(ctx, id, () => (ctx as any).runMutation(api.vaultAccess.endGive, { ref: id, conversation_id: conversationId })),
  askSecretAccess: async (ctx, userId, [id, why]: [string, string]) => liveSecretWrite(ctx, id, async () => {
    const row: any = await ctx.db.get(opsRowId(ctx, "secrets", id) as any);
    return await (ctx as any).runMutation(api.secrets.request, { name: row.name, why, ...(String(row.workspace).startsWith("team:") ? { team_id: String(row.workspace).slice(5) } : {}) });
  }),
  setVaultAdminsOnly: async (ctx, userId, [teamId, on]: [string, boolean]) =>
    refuseOnError(await (ctx as any).runMutation(api.vaultAccess.setAdminsOnly, { team_id: teamId, on })),
  createVaultGroup: async (ctx, userId, [teamId, name]: [string, string]) =>
    refuseOnError(await (ctx as any).runMutation(api.vaultAccess.createGroup, { team_id: teamId, name })),
  renameVaultGroup: async (ctx, userId, [groupId, name]: [string, string]) => isServerId(groupId) ? refuseOnError(await (ctx as any).runMutation(api.vaultAccess.renameGroup, { group_id: groupId, name })) : undefined,
  setVaultGroupMember: async (ctx, userId, [groupId, user, member, grant]: [string, { _id: string }, boolean, string?]) =>
    isServerId(groupId) ? refuseOnError(await (ctx as any).runMutation(api.vaultAccess.setGroupMember, { group_id: groupId, user_id: user._id, member, grant })) : undefined,
  deleteVaultGroup: async (ctx, userId, [groupId]: [string]) => isServerId(groupId) ? refuseOnError(await (ctx as any).runMutation(api.vaultAccess.deleteGroup, { group_id: groupId })) : undefined,
};
