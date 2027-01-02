import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { deleteBookmarkWithRevision } from "./bookmarkViewWrites";
import { noteRequestedLogDelete } from "./lib/recordsKept";
import { ACCESS_ROWS } from "./lib/accountAccess";
import { forgetVoice } from "./lib/voiceForget";
import { sha256Hex } from "./lib/hash";

// Deleting an account runs in budgeted background passes: an account with a
// few hundred sessions holds far more rows than one mutation can delete inside
// its time limit. Access goes first (lib/accountAccess.ts), so the
// account is unusable from the first pass; the user row and its sign-in
// identities go last, once nothing else references it.

// (table, index, field) for every row the account owns. Index leads on field.
const AFTER_CONVERSATIONS: ReadonlyArray<readonly [string, string, string]> = [
  ["decisions", "by_user_id", "user_id"],
  ["patterns", "by_user_id", "user_id"],
  ["recovery_passes", "by_user_device", "user_id"],
  ["account_limits", "by_user_email", "user_id"],
  ["account_meter_days", "by_user_day", "user_id"],
  // The logins of their machines' accounts, a teammate's pooled one included.
  ["device_account_names", "by_user_device", "user_id"],
  ["sync_cursors", "by_user_id", "user_id"],
  ["rate_limits", "by_user_endpoint", "user_id"],
  ["pending_messages", "by_user_status", "from_user_id"],
  ["managed_sessions", "by_user_id", "user_id"],
  ["side_answers", "by_user", "user_id"],
  ["session_recaps", "by_user_created", "user_id"],
  ["priorities", "by_user_workspace_status", "user_id"],
  ["priority_pass_runs", "by_user_workspace_started", "user_id"],
  ["priority_pass_schedules", "by_user_workspace", "user_id"],
  ["priority_classifications", "by_user_workspace_at", "user_id"],
  ["priority_unfiled", "by_user_workspace_at", "user_id"],
  ["priority_corrections", "by_user_workspace_created", "user_id"],
  ["priority_notes", "by_owner_created", "owner"],
  ["priority_progress", "by_owner_created", "owner"],
  // A person's voice samples (biometric): gone with the account.
  ["voiceprints", "by_user", "user_id"],
  ["passkeys", "by_user", "user_id"],
  ["mcp_bearer_reads", "by_user", "user_id"],
  // Their texts with codecast's line, then the paired phone itself.
  ["channel_messages", "by_user_created", "user_id"],
  ["phone_pair_tokens", "by_user", "user_id"],
  ["phone_links", "by_user", "user_id"],
  ["suggestion_outcomes", "by_user_created", "user_id"],
  // The texts of their plans, agent versions and what they typed into a plan doc.
  ["plan_versions", "by_user", "user_id"],
  // The notes they wrote on a plan, on a teammate's session too (the owner's go with the session, plan_rounds with it).
  ["plan_notes", "by_author_client", "author_id"],
  ["notifications", "by_recipient", "recipient_user_id"],
  // The ids their conversations left, kept so a daemon is never told to erase a kept session's files: nothing reads them once the account is gone.
  // Their deleted_sessions rows stay: they are the record that something was deleted.
  ["left_session_ids", "by_user_session", "user_id"],
  ["daemon_logs", "by_user_timestamp", "user_id"],
  ["reviews", "by_reviewer", "reviewer_user_id"],
  ["team_activity_events", "by_actor", "actor_user_id"],
  ["directory_team_mappings", "by_user_id", "user_id"],
  ["client_state", "by_user_id", "user_id"],
  // The tasks the account's sessions shepherd.
  ["task_shepherds", "by_user_id", "user_id"],
  ["authAccounts", "userIdAndProvider", "userId"],
];

const PASS_BUDGET = 500;
const CONVERSATIONS_PER_PASS = 100;
// Leaving a team reads and writes across it, so a pass ends one.
const MEMBERSHIPS_PER_PASS = 1;

// A missing blob leaves only the ownership row to remove. Other storage
// failures must abort the mutation so the uploader can retry.
export async function deleteImageUpload(ctx: MutationCtx, image: Doc<"image_uploads"> | Doc<"closed_pictures">): Promise<void> {
  if (await ctx.db.system.get(image.storage_id)) await ctx.storage.delete(image.storage_id);
  await ctx.db.delete(image._id);
}

// A STOP outlives the link and the account it was sent to. The rules live here
// so users.ts loads no extra file.
const phoneHash = (handle: string) => sha256Hex(`linq-stop:${handle}`);

// Older links only carry opted_out_at. Preserve those STOPs when the
// person removes or replaces the link, just like a STOP before pairing.
export async function phoneOptOut(ctx: QueryCtx, handle: string) {
  const hash = await phoneHash(handle);
  return ctx.db.query("phone_opt_outs").withIndex("by_hash", (q) => q.eq("handle_hash", hash)).unique();
}

export async function changePhoneConsent(ctx: MutationCtx, handle: string, change: "stop" | "start") {
  const row = await phoneOptOut(ctx, handle);
  if (change === "stop" && !row) await ctx.db.insert("phone_opt_outs", { handle_hash: await phoneHash(handle) });
  if (change === "start" && row) await ctx.db.delete(row._id);
}

export async function deletePhoneLink(ctx: MutationCtx, link: Doc<"phone_links">) {
  if (link.opted_out_at) await changePhoneConsent(ctx, link.handle, "stop");
  await ctx.db.delete(link._id);
}

async function deleteOwned(
  ctx: MutationCtx,
  userId: Id<"users">,
  tables: ReadonlyArray<readonly [string, string, string]>,
  budget: number,
): Promise<number> {
  for (const [table, index, field] of tables) {
    if (budget <= 0) break;
    const rows = await (ctx.db as any)
      .query(table)
      .withIndex(index, (q: any) => q.eq(field, userId))
      .take(budget);
    for (const row of rows) {
      if (table === "phone_links") await deletePhoneLink(ctx, row);
      else await ctx.db.delete(row._id);
    }
    if (table === "authSessions") for (const row of rows) await ctx.scheduler.runAfter(0, internal.refreshSecrets.forget, { session_id: row._id });
    if (table === "daemon_logs") await noteRequestedLogDelete(ctx, userId, rows.length);
    budget -= rows.length;
  }
  return budget;
}

// Texts from the person's number before it paired carry the handle but no
// user_id, so the by-user sweep misses them. Runs while phone_links still
// names the handles. Only a verified handle counts, and rows another account
// owns stay.
async function deletePrePairingTexts(ctx: MutationCtx, userId: Id<"users">, budget: number): Promise<number> {
  const links = await ctx.db.query("phone_links").withIndex("by_user", (q) => q.eq("user_id", userId)).collect();
  for (const link of links) {
    if (budget <= 0) break;
    if (!link.verified_at) continue;
    const rows = await ctx.db
      .query("channel_messages")
      .withIndex("by_handle_kind", (q) => q.eq("handle", link.handle))
      .filter((q) => q.eq(q.field("user_id"), undefined))
      .take(budget);
    for (const row of rows) await ctx.db.delete(row._id);
    budget -= rows.length;
  }
  return budget;
}

/** The changes in the person's own workspace, each with its writers and notes. A team's changes stay with the team, as its tasks do. */
async function deleteOwnChanges(ctx: MutationCtx, userId: Id<"users">, budget: number): Promise<number> {
  while (budget > 0) {
    const change = await ctx.db.query("code_changes").withIndex("by_workspace_updated", (q) => q.eq("workspace", `user:${userId}`)).first();
    if (!change) break;
    for (const table of ["code_change_writers", "change_notes"] as const) {
      const rows = budget > 0 ? await ctx.db.query(table).withIndex("by_change", (q) => q.eq("change_id", change._id)).take(budget) : [];
      for (const row of rows) await ctx.db.delete(row._id);
      budget -= rows.length;
    }
    // Its own row goes last, so a pass that ran out finds what is left of it again.
    if (budget <= 0) break;
    await ctx.db.delete(change._id);
    budget--;
  }
  return budget;
}

/** One budgeted pass over the account. Returns true when rows remain. */
export async function purgeAccountPass(ctx: MutationCtx, userId: Id<"users">): Promise<boolean> {
  let budget = await deleteOwned(ctx, userId, ACCESS_ROWS, PASS_BUDGET);
  if (budget <= 0) return true;

  // A deleted account leaves its teams the way anyone does: its seat, its logins on the team's machines, its Vault
  // access and its place in chat all end with the membership.
  const memberships = await ctx.db.query("team_memberships").withIndex("by_user_id", (q) => q.eq("user_id", userId)).take(MEMBERSHIPS_PER_PASS);
  for (const membership of memberships) await ctx.runMutation(internal.teamOwnerRelease.leaveForDeletedAccount, { user_id: userId, team_id: membership.team_id });
  if (memberships.length === MEMBERSHIPS_PER_PASS) return true;

  // Each conversation's own rows are purged by its own scheduled job.
  const conversations = await ctx.db
    .query("conversations")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .take(CONVERSATIONS_PER_PASS);
  for (const conv of conversations) {
    await ctx.db.delete(conv._id);
    await ctx.scheduler.runAfter(0, internal.sessionDelete.purgeConversationRows, {
      conversation_id: String(conv._id),
    });
  }
  if (conversations.length === CONVERSATIONS_PER_PASS) return true;

  const bookmarks = await ctx.db
    .query("bookmarks")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .take(budget);
  for (const b of bookmarks) await deleteBookmarkWithRevision(ctx, b);
  budget -= bookmarks.length;
  if (budget <= 0) return true;

  // Public image addresses outlive every embed. Remove the blob with the
  // ownership record so account deletion cannot leave an undeletable image.
  const images = await ctx.db.query("image_uploads").withIndex("by_user", q => q.eq("user_id", userId)).take(budget);
  for (const image of images) await deleteImageUpload(ctx, image);
  budget -= images.length;
  if (budget <= 0) return true;
  const closed = await ctx.db.query("closed_pictures").withIndex("by_user", q => q.eq("user_id", userId)).take(budget);
  for (const picture of closed) await deleteImageUpload(ctx, picture);
  budget -= closed.length;
  if (budget <= 0) return true;

  budget = await deletePrePairingTexts(ctx, userId, budget);
  if (budget <= 0) return true;

  budget = await deleteOwned(ctx, userId, AFTER_CONVERSATIONS, budget);
  if (budget <= 0) return true;

  budget = await deleteOwnChanges(ctx, userId, budget);
  if (budget <= 0) return true;

  await forgetNoticeAccount(ctx, userId);
  if (await ctx.db.get(userId)) await ctx.db.delete(userId);
  return false;
}

export const purgeAccount = internalMutation({
  args: { user_id: v.id("users") },
  handler: async (ctx, args): Promise<void> => {
    if (await purgeAccountPass(ctx, args.user_id)) {
      await ctx.scheduler.runAfter(0, internal.accountDelete.purgeAccount, args);
    }
  },
});

/** The signed-in user deletes their own account. Returns at once; the data
 *  goes in background passes, starting with every way to sign in. */
export async function startAccountDeletion(ctx: MutationCtx) {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Not authenticated");
  if (!(await ctx.db.get(userId))) throw new Error("User not found");
  // Before the memberships go: forgetting a voice scrubs the suggestions
  // naming it in each of the person's teams, and asks engines to drop copies.
  await forgetVoice(ctx, userId);
  await ctx.scheduler.runAfter(0, internal.accountDelete.purgeAccount, { user_id: userId });
  return { completed: true, message: "Account permanently deleted" };
}

// Support path: delete an account on its owner's behalf (packages/convex/run.sh).
export const adminDeleteAccount = internalMutation({
  args: { email: v.string() },
  handler: async (ctx, args) => {
    const user = await ctx.db
      .query("users")
      .withIndex("email", (q) => q.eq("email", args.email))
      .unique();
    if (!user) throw new Error("User not found");
    await ctx.scheduler.runAfter(0, internal.accountDelete.purgeAccount, { user_id: user._id });
    return { user_id: user._id };
  },
});

// The log of the account mail (account_notice_mails, accountNotice.ts).

export const normalAddress = (address: string | undefined) => (address ?? "").trim().toLowerCase();

/** The accounts among `ids` that exist and have this address now, in the order given. */
export async function addressHolders(ctx: QueryCtx, ids: Id<"users">[], address_hash: string): Promise<Doc<"users">[]> {
  const holders: Doc<"users">[] = [];
  for (const id of ids) {
    const user = await ctx.db.get(id);
    if (user?.email && (await sha256Hex(normalAddress(user.email))) === address_hash) holders.push(user);
  }
  return holders;
}

/** Takes a deleted account out of the log. A row stands for an address, so it stays with the accounts that still have
 *  the address, and goes when there is none. */
export async function forgetNoticeAccount(ctx: MutationCtx, userId: Id<"users">): Promise<void> {
  // No index reaches into same_address. The table holds one mail per person and send, of two sends.
  const rows = await ctx.db.query("account_notice_mails").collect();
  for (const row of rows) {
    const ids = [row.user_id, ...(row.same_address ?? [])];
    if (!ids.includes(userId)) continue;
    const [first, ...rest] = await addressHolders(ctx, ids.filter((id) => id !== userId), row.address_hash);
    if (first) await ctx.db.patch(row._id, { user_id: first._id, same_address: rest.map((u) => u._id) });
    else await ctx.db.delete(row._id);
  }
}
