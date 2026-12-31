import { conversationProjectRoot, foldCheckoutsByRepository, knownCheckoutRoots, type ProjectTally } from "@codecast/convex/convex/projectPaths";
import { repositoryKeyOfRemote } from "@codecast/shared/contracts";
import { isScratchFolder } from "./railFolderFilter";

type FolderRow = { git_root?: string | null; project_path?: string | null; git_remote_url?: string | null; updated_at: number };

/**
 * The sidebar's folders, busiest first. One entry per repository, the same
 * folding the new-session picker gets from the server (projectPaths.ts), so all
 * worktrees of a repo are one workspace that opens its main checkout. Scratch
 * folders are left out, as they are from the Filter menu's short list, except
 * a checkout of a known repository (it may be open only in generated
 * worktrees) and the one being filtered by, whose row turns the filter off.
 */
export function sidebarFolders(conversations: readonly FolderRow[], selected?: string | null): string[] {
  const checkouts = knownCheckoutRoots(conversations);
  const tallies = new Map<string, ProjectTally>();
  for (const c of conversations) {
    const path = conversationProjectRoot(c, checkouts);
    if (!path) continue;
    const tally = tallies.get(path);
    if (tally) {
      tally.count++;
      tally.lastActive = Math.max(tally.lastActive, c.updated_at);
      tally.repository ??= repositoryKeyOfRemote(c.git_remote_url) ?? undefined;
    } else {
      tallies.set(path, { path, count: 1, lastActive: c.updated_at, repository: repositoryKeyOfRemote(c.git_remote_url) ?? undefined });
    }
  }
  const nameOf = (path: string) => path.split("/").pop()!;
  // The fold keeps one entry per home directory; the same repo on two
  // machines is still one workspace here, under its busiest path.
  const seen = new Set<string>();
  return foldCheckoutsByRepository(Array.from(tallies.values()))
    .filter((p) => p.path === selected || !!p.repository || !isScratchFolder(nameOf(p.path), p.count))
    .sort((a, b) => b.count - a.count || b.lastActive - a.lastActive)
    .map((p) => p.path)
    .filter((path) => !seen.has(nameOf(path)) && !!seen.add(nameOf(path)));
}
