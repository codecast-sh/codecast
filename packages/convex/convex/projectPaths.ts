// Pure helpers for turning a raw cwd/git_root into the canonical "project root"
// shown by the recent-projects picker. Pure (shared contracts only) so it can be unit
// tested with `bun test` (see projectPaths.test.ts).

import { normalizeRemoteAddress } from "@codecast/shared/contracts/remoteUrl";
import { checkoutRootOfPath, deepestRootHolding, isHomeDirectoryPath } from "@codecast/shared/contracts";

/** Temp dirs and bare home directories or shallower: never a real project. */
function isPhantomProjectPath(p: string): boolean {
  if (/^\/(tmp|var|private\/tmp|private\/var)\//.test(p)) return true;
  // A cwd that fell back to $HOME (or shallower) is not a real project — drop it
  // here rather than relying on the recent-projects local-root filter, which
  // only runs when the daemon heartbeat is fresh and so lets phantoms flicker in.
  const segs = p.split('/').filter(Boolean);
  if (segs.length === 0) return true; // "/" or ""
  if (isHomeDirectoryPath(p)) return true; // /root, /Users/<name>, /home/<name>
  return (segs[0] === 'Users' || segs[0] === 'home') && segs.length === 1; // /Users, /home
}

/**
 * A raw cwd/git_root as a project folder, or null if it is not a real project we
 * should ever surface as a chip.
 *
 * Rejects temp dirs and bare home directories or shallower (/Users/m1,
 * /home/ubuntu, /root, /): those come from a session whose cwd fell back to
 * $HOME and are phantoms. Folds worktrees into their repository
 * (checkoutRootOfPath: .codecast/worktrees/<x>, .conductor/<x>,
 * .git/worktrees/<x>, .git/cast-line/<x>).
 */
export function normalizeProjectPath(raw: string): string | null {
  const p = checkoutRootOfPath(raw);
  return isPhantomProjectPath(p) ? null : p;
}

/**
 * The project folder a session belongs to, for the recent-projects picker and
 * the sidebar's workspaces.
 *
 * A git_root already names the checkout, so it is taken as it stands (a
 * worktree folded into its repository). A bare cwd (a subagent, a session from
 * an older daemon, a plain subfolder that is no checkout at all) belongs to the
 * deepest of `knownRoots` that contains it, else to the cwd itself. Callers
 * pass the checkouts other sessions named and the machines' own project
 * folders (devices.local_project_roots), so ~/src/video-runs/gen-04 counts
 * toward ~/src/video-runs instead of being a project of its own. Guessing the
 * repo from the folder layout (one level below a folder named code or src)
 * files ~/code/work/GitHub/<repo> under ~/code/work, which is not a checkout,
 * and a new session started from that chip lands there.
 */
export function conversationProjectRoot(
  conv: { git_root?: string | null; project_path?: string | null },
  knownRoots: Iterable<string> = [],
): string | null {
  if (!conv.git_root) {
    const cwd = conv.project_path ? normalizeProjectPath(conv.project_path) : null;
    if (!cwd) return null;
    const root = deepestRootHolding(cwd, knownRoots);
    return root && !isPhantomProjectPath(root) ? root : cwd;
  }
  const root = checkoutRootOfPath(conv.git_root);
  return isPhantomProjectPath(root) ? null : root;
}

/** The checkouts named by the git_roots of these sessions, for conversationProjectRoot. */
export function knownCheckoutRoots(convs: Iterable<{ git_root?: string | null }>): Set<string> {
  const roots = new Set<string>();
  for (const conv of convs) {
    const root = conv.git_root ? conversationProjectRoot(conv) : null;
    if (root) roots.add(root);
  }
  return roots;
}

/**
 * The roots a session's cwd counts toward: every checkout these sessions name,
 * plus each machine project folder that holds none of them. A cwd that is no
 * checkout of its own (a plain subfolder like ~/src/video-runs/gen-04) counts
 * toward the deepest of these that holds it. A machine folder that holds
 * checkouts (~/code/work.noindex/GitHub/<repo>) is a container of projects,
 * not one: a loose cwd beside those checkouts stands as itself.
 */
export function knownProjectRoots(convs: Iterable<{ git_root?: string | null }>, machineRoots: string[]): Set<string> {
  const checkoutRoots = [...knownCheckoutRoots(convs)];
  const holdsCheckout = (root: string) => checkoutRoots.some((c) => c.startsWith(`${root}/`));
  return new Set([...checkoutRoots, ...machineRoots.filter((root) => !holdsCheckout(root))]);
}

export type ProjectTally = {
  path: string;
  count: number;
  lastActive: number;
  /** repositoryKeyOfRemote of the checkout; absent for a plain folder. */
  repository?: string;
};

export type FoldedProject = ProjectTally & {
  /**
   * The repository's checkout on each machine layout that has one (one path
   * per home directory), most used first; `path` is the first. The picker
   * lists the repository once and opens the checkout the chosen machine holds.
   */
  checkouts?: string[];
};

const homeOf = (path: string): string => path.match(/^\/(?:Users|home)\/[^/]+/)?.[0] ?? (path.startsWith("/root/") ? "/root" : "");

/**
 * One entry per repository, carrying the sessions of all its checkouts on
 * every machine: a repo worked on through a thousand worktrees and on three
 * machines is one project, and as separate rows it would push every other
 * project off a capped list.
 *
 * Within each home directory (one machine layout) the entry opens the checkout
 * named after the repo, the main one by convention, and failing that the most
 * used. Worktrees kept under a dot folder (~/.codex/worktrees/<id>/<repo>)
 * borrow the repo's name without being its main checkout, so they don't count
 * as named after it. Those per-home checkouts are listed in `checkouts`, the
 * most used home first, so the picker can open the one its machine holds.
 * A folder with no repository stays one entry per path.
 */
export function foldCheckoutsByRepository(tallies: ProjectTally[]): FoldedProject[] {
  const groups = new Map<string, ProjectTally[]>();
  for (const tally of tallies) {
    const key = tally.repository ? `repo:${tally.repository}` : `path:${tally.path}`;
    const group = groups.get(key);
    if (group) group.push(tally);
    else groups.set(key, [tally]);
  }
  return Array.from(groups.values(), (group) => {
    if (!group[0].repository) return group[0];
    const repoName = group[0].repository.split("/").pop()?.toLowerCase();
    const named = (p: ProjectTally) =>
      p.path.split("/").pop()?.toLowerCase() === repoName && !/\/\.[^/]+\//.test(p.path) ? 1 : 0;
    const byHome = new Map<string, ProjectTally[]>();
    for (const p of group) {
      const home = homeOf(p.path);
      const list = byHome.get(home);
      if (list) list.push(p);
      else byHome.set(home, [p]);
    }
    const perHome = Array.from(byHome.values(), (list) => {
      const [chosen] = [...list].sort(
        (a, b) => named(b) - named(a) || b.count - a.count || b.lastActive - a.lastActive,
      );
      return {
        path: chosen.path,
        count: list.reduce((sum, p) => sum + p.count, 0),
        lastActive: Math.max(...list.map((p) => p.lastActive)),
      };
    }).sort((a, b) => b.count - a.count || b.lastActive - a.lastActive);
    return {
      path: perHome[0].path,
      repository: group[0].repository,
      count: perHome.reduce((sum, p) => sum + p.count, 0),
      lastActive: Math.max(...perHome.map((p) => p.lastActive)),
      ...(perHome.length > 1 ? { checkouts: perHome.map((p) => p.path) } : {}),
    };
  });
}

/**
 * Directory-overlap project bound: true when one path contains the other
 * (e.g. ~/src/union-mobile vs ~/src/union-mobile/outreach), so a cwd deeper
 * inside a repo still claims the repo's sessions and vice versa. Used by the
 * CLI label views to scope "the current project" from the caller's cwd.
 */
export function projectOverlaps(boundRaw: string, raw: string | null | undefined): boolean {
  if (!raw) return false;
  const bound = boundRaw.replace(/\/+$/, "");
  const p = raw.replace(/\/+$/, "");
  return p === bound || p.startsWith(bound + "/") || bound.startsWith(p + "/");
}

/** Whether a project is equal to, or nested beneath, a root reported by a device. */
export function pathWithinLocalRoots(pathRaw: string, roots: string[]): boolean {
  const projectPath = pathRaw.replace(/\/+$/, "");
  return roots.some((rootRaw) => {
    const root = rootRaw.replace(/\/+$/, "");
    return projectPath === root || projectPath.startsWith(root + "/");
  });
}

/**
 * The project a directory belongs to: the one whose project_path contains it
 * (pathWithinLocalRoots), the deepest such path when several do. Projects that
 * share that path are told apart by the repo's line profile default
 * (projects.line_profile.default); still more than one is no answer, because
 * guessing files a signal into a line nobody there is watching.
 */
export function projectContainingPath<P extends { project_path?: string; line_profile?: { default?: boolean } }>(
  projects: P[],
  dirRaw: string | null | undefined,
): P | null {
  if (!dirRaw) return null;
  const depth = (p: P) => p.project_path!.replace(/\/+$/, "").length;
  const holding = projects.filter((p) => p.project_path && pathWithinLocalRoots(dirRaw, [p.project_path]));
  if (holding.length === 0) return null;
  const deepest = Math.max(...holding.map(depth));
  let best = holding.filter((p) => depth(p) === deepest);
  if (best.length > 1) best = best.filter((p) => p.line_profile?.default);
  return best.length === 1 ? best[0] : null;
}

export interface GitMetaSource {
  git_remote_url?: string | null;
  git_root?: string | null;
  updated_at?: number | null;
  started_at?: number | null;
}

/**
 * Recover the git remote (and real repo root) for a session created from a task.
 *
 * A task stores `project_path` but NOT `git_remote_url`, so a conversation
 * created from a task inherits the path with no remote. When that path is
 * foreign — recorded on a different machine than the one now running the session
 * (e.g. an EC2 box's `/Users/ec2-user/...`) — the owning daemon can't remap it
 * to the user's local checkout: `resolveLocalProjectPath` needs the remote URL
 * to find sibling checkouts and bails without it, surfacing a spurious "clone it
 * first" banner even though the user has the repo locally under a different path.
 *
 * The remote was recorded by a daemon on the task's *source* conversations.
 * Pick the most-recently-active source that carries a `git_remote_url`; return
 * its repo root too so the caller can preserve the in-repo subpath on remap.
 */
export function pickInheritedGitMeta(
  sources: GitMetaSource[],
): { git_remote_url: string | null; git_root: string | null } {
  let best: GitMetaSource | null = null;
  let bestT = -Infinity;
  for (const s of sources) {
    if (!s?.git_remote_url) continue;
    const t = s.updated_at ?? s.started_at ?? 0;
    if (t > bestT) { bestT = t; best = s; }
  }
  return {
    git_remote_url: normalizeRemoteAddress(best?.git_remote_url ?? null),
    git_root: best?.git_root ?? null,
  };
}

export function matchesPathPrefix(projectPath: string | null | undefined, pathPrefix: string) {
  return !!projectPath && (
    projectPath === pathPrefix ||
    projectPath.startsWith(pathPrefix + "/")
  );
}

export function getConversationProjectPath(conv: { git_root?: string | null; project_path?: string | null }) {
  return conv.git_root || conv.project_path || null;
}

export function getPathPrefixUpperBound(pathPrefix: string) {
  return `${pathPrefix}\uffff`;
}

export function getRepoNameFromPath(path: string | null | undefined) {
  if (!path) return null;
  const parts = path.split("/").filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!part.startsWith(".")) {
      return part.toLowerCase();
    }
  }
  return null;
}

export function getRepoKeyFromRemote(remote: string | null | undefined) {
  if (!remote) return null;
  const normalized = remote.trim().replace(/\/+$/, "");
  const githubMatch = normalized.match(/github\.com[:/](.+?)(?:\.git)?$/i);
  if (githubMatch?.[1]) {
    return githubMatch[1].toLowerCase();
  }
  const genericMatch = normalized.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
  return genericMatch?.[1]?.toLowerCase() || null;
}

/**
 * The repository folder name a doc's path belongs to: the checkout of a known
 * session containing it (conversationProjectRoot), else the path's own folder.
 */
export function repoName(path: string, checkouts: Set<string>): string {
  const root = conversationProjectRoot({ project_path: path }, checkouts) ?? path;
  return root.split('/').filter(Boolean).pop() || path;
}

function docGitRoot(d: any, convMap: Map<string, any>): string | null {
  const cid = d.conversation_id || d.related_conversation_ids?.[0];
  if (cid) {
    const conv = convMap.get(String(cid));
    if (conv?.git_root) return conv.git_root;
  }
  return null;
}

export function dedupeProjectPaths(paths: string[], checkouts: Set<string>, docs?: any[], convMap?: Map<string, any>): string[] {
  const gitRootForPath = new Map<string, string>();
  if (docs && convMap) {
    for (const d of docs) {
      if (!d.project_path) continue;
      const root = docGitRoot(d, convMap);
      if (root) gitRootForPath.set(d.project_path, root);
    }
  }

  const byName = new Map<string, string>();
  for (const path of paths) {
    const root = gitRootForPath.get(path);
    const name = root ? root.split('/').filter(Boolean).pop() || path : repoName(path, checkouts);
    const existing = byName.get(name);
    if (!existing || (path.includes('/src/') && !existing.includes('/src/'))) {
      byName.set(name, path);
    }
  }
  return Array.from(byName.values());
}

export function docRepoName(d: any, convMap: Map<string, any>, checkouts: Set<string>): string {
  const root = docGitRoot(d, convMap);
  if (root) return root.split('/').filter(Boolean).pop() || root;
  return d.project_path ? repoName(d.project_path, checkouts) : "";
}
