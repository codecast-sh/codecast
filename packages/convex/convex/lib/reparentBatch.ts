// What many reparents to ONE role resolve once: sessionOwnership's reparent
// core in its batch form (a takeover). Split out of sessionOwnership.ts for its
// max-lines pin.
import type { Id } from "../_generated/dataModel";
import { requireRole, userCanAdminRole } from "./orgAccess";
import { findOwnableConversation } from "./sessionTell";
import { sharedOwnersReads } from "./ownersAudit";

// The takeover moves up to 100 sessions in one transaction, and each used to
// resolve the same role, the same admin check, the same acting person and the
// same sender again: 16 reads a session. `read` memoizes user and role docs, which no reparent
// writes; conversations are never read through it. `ownersModel` is
// ownersModelOn read once per team (or runner) for the batch.
export type ReparentBatch = {
  role: any;
  canReshape: boolean;
  actor: any;
  sender: any | null;
  read: (id: any) => Promise<any>;
  ownersModel: (conversation: any) => Promise<boolean>;
};

export async function prepareReparentBatch(ctx: { db: any }, authUserId: Id<"users">, roleRef: string, fromSession?: string): Promise<ReparentBatch> {
  const role = await requireRole(ctx, authUserId, roleRef, "access");
  const { read, ownersModel } = sharedOwnersReads(ctx, [role]);
  const fromRef = fromSession?.trim();
  return {
    role,
    canReshape: await userCanAdminRole(ctx, authUserId, role),
    actor: await read(authUserId),
    sender: fromRef ? await findOwnableConversation(ctx, authUserId, fromRef) : null,
    read,
    ownersModel,
  };
}
