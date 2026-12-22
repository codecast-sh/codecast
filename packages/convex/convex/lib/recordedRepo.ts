import type { Id } from "../_generated/dataModel";
import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";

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
