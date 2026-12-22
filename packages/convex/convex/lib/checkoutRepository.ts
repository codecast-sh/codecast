// The repository a folder is a checkout of, read off the sessions recorded
// there. A leaf: users.ts stamps mappings with it, and privacy.ts and the
// composer's preview read it for a session that does not exist yet.
import { matchDirectoryMapping, type DirectoryRuleFacts } from "@codecast/shared/team/directoryRules";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";
import type { Id } from "../_generated/dataModel";

// The repository a checkout root is a clone of, read off the sessions
// recorded there: the daemon stamps every session's origin, so the newest
// session in the folder knows. Undefined for a folder with no remote or no
// synced session yet; the backfill fills it in once a session lands.
export async function repositoryOfCheckout(ctx: any, userId: any, root: string): Promise<string | undefined> {
  return (await checkoutSessions(ctx, userId, root)).repository;
}

async function checkoutSessions(ctx: any, userId: any, root: string): Promise<{ any: boolean; repository?: string }> {
  const rows = await ctx.db
    .query("conversations")
    .withIndex("by_user_git_root", (q: any) => q.eq("user_id", userId).eq("git_root", root))
    .order("desc")
    .take(20);
  for (const row of rows) {
    const key = repositoryKeyOfRemote(row.git_remote_url);
    if (key) return { any: true, repository: key };
  }
  return { any: rows.length > 0 };
}

const ENCLOSING_CHECKOUT_DEPTH = 8;

/**
 * The repository a session about to start in a folder would reach a rule
 * through. A new session has no remote until its machine reports the
 * checkout, so this is a guess from the sessions already recorded in the
 * folder, or in the nearest folder above it that holds any (the composer may
 * name a folder inside a clone). Only read where it can decide something: no
 * path rule covers the folder, and some rule names a repository.
 *
 * The composer's menu names a team from it, and a pick made in that menu goes
 * to the team it named (privacy.ts buildCreationShare). Nothing is shared on
 * it without a pick: the create's own default resolves by path.
 */
export async function newSessionRepository(ctx: any, userId: any, mappings: DirectoryRuleFacts[], folder: string | undefined): Promise<string | undefined> {
  if (!folder || !mappings.some((m) => m.repository) || matchDirectoryMapping(mappings, folder)) return undefined;
  let at = folder.replace(/\/+$/, "");
  for (let depth = 0; depth < ENCLOSING_CHECKOUT_DEPTH && at.lastIndexOf("/") > 0; depth++) {
    const found = await checkoutSessions(ctx, userId, at);
    if (found.any) return found.repository;
    at = at.slice(0, at.lastIndexOf("/"));
  }
  return undefined;
}

/** The repository a folder holds, as the person's own earlier sessions
 *  recorded it: a session in the folder itself, else one whose checkout root
 *  is the folder or a folder above it. Null when none of them saw a remote. */
export async function recordedRepoForFolder(
  ctx: { db: any },
  userId: Id<"users">,
  folder: string | null,
): Promise<{ git_root: string; git_remote_url: string } | null> {
  if (!folder || !folder.startsWith("/")) return null;
  const inFolder: any[] = await ctx.db
    .query("conversations")
    .withIndex("by_user_project_path", (q: any) => q.eq("user_id", userId).eq("project_path", folder))
    .order("desc")
    .take(8);
  const direct = inFolder.find((c) => c.git_remote_url && c.git_root);
  if (direct) return { git_root: direct.git_root!, git_remote_url: normalizeRemoteAddress(direct.git_remote_url!) };
  let dir = folder.replace(/\/+$/, "");
  for (let depth = 0; dir && dir !== "/" && depth < 8; depth++) {
    const rows: any[] = await ctx.db
      .query("conversations")
      .withIndex("by_user_git_root", (q: any) => q.eq("user_id", userId).eq("git_root", dir))
      .order("desc")
      .take(4);
    const hit = rows.find((c) => c.git_remote_url);
    if (hit) return { git_root: dir, git_remote_url: normalizeRemoteAddress(hit.git_remote_url!) };
    dir = dir.slice(0, dir.lastIndexOf("/"));
  }
  return null;
}
