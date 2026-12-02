// The repository a folder is a checkout of, for a session that has no remote
// of its own yet: one being started from the composer, before any machine has
// reported the checkout. Read from the owner's latest sessions recorded in
// that folder. Without it a rule that reaches the folder only through its
// repository (a share on another clone, privacy.ts matchDirectoryMapping) is
// missed at creation, and the session is born private until its machine
// stamps the remote.
//
// A leaf: privacy.ts and dispatch.ts both read it.
import { matchDirectoryMapping, type DirectoryRuleFacts } from "@codecast/shared/team/directoryRules";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import type { Id } from "../_generated/dataModel";

const FOLDER_REPOSITORY_SCAN = 20;

/** Only read where it can decide something: no path rule covers the folder, and some rule names a repository. */
export async function folderRepository(
  ctx: { db: any },
  ownerId: Id<"users">,
  mappings: DirectoryRuleFacts[],
  conversationPath: string | undefined,
): Promise<string | undefined> {
  if (!conversationPath || !mappings.some((m) => m.repository)) return undefined;
  if (matchDirectoryMapping(mappings, conversationPath)) return undefined;
  for (const [index, field] of [["by_user_git_root", "git_root"], ["by_user_project_path", "project_path"]] as const) {
    const recent = await ctx.db
      .query("conversations")
      .withIndex(index, (q: any) => q.eq("user_id", ownerId).eq(field, conversationPath))
      .order("desc")
      .take(FOLDER_REPOSITORY_SCAN);
    for (const conv of recent) {
      const repository = repositoryKeyOfRemote(conv.git_remote_url);
      if (repository) return repository;
    }
  }
  return undefined;
}
