// Pure narrowing logic for session query operators (sessionQuerySearch.ts
// wraps these with db reads; tests hit them directly with bun:test).
//
// Every operator turns into a candidate map, conversation id -> the time of
// the activity that matched (a file edit, a commit), or undefined when the
// operator matches the session as a whole (a label, a pull request link).
// Maps intersect, so operators AND together; the matched time orders an
// operator-only result by the recency of the matching change.

import { normalizeRepoName } from "@codecast/shared/search";

export type Candidates = Map<string, number | undefined>;

/** Keep ids present in both, carrying the newest matched time either side has. */
export function intersectCandidates(a: Candidates | null, b: Candidates): Candidates {
  if (a === null) return b;
  const out: Candidates = new Map();
  for (const [id, at] of a) {
    if (!b.has(id)) continue;
    const other = b.get(id);
    out.set(id, at === undefined ? other : other === undefined ? at : Math.max(at, other));
  }
  return out;
}

/** Record a matched time for an id, keeping the newest. */
export function addCandidate(map: Candidates, id: string, at?: number): void {
  const prev = map.get(id);
  if (!map.has(id) || (at !== undefined && (prev === undefined || at > prev))) map.set(id, at);
}

export function inWindow(ts: number, after?: number, before?: number): boolean {
  return (after === undefined || ts >= after) && (before === undefined || ts <= before);
}

/**
 * The absolute paths a file operator names. Stored edit paths are absolute
 * and each session's checkout sits somewhere else (another home directory, a
 * worktree), so a repo-relative path is tried under every checkout root the
 * viewer's sessions ran in. An absolute path names itself.
 */
export function fileQueryPrefixes(path: string, roots: string[]): string[] {
  if (path.startsWith("/")) return [path];
  const out = new Set<string>();
  for (const root of roots) {
    if (!root.startsWith("/")) continue;
    out.add(`${root.replace(/\/+$/, "")}/${path}`);
  }
  return [...out];
}

// A folder of worktrees (`<repo>/.codecast/worktrees/`, `.claude/worktrees/`)
// holds a checkout per task and can hold hundreds, all sorting together. The
// root walk takes every other checkout first and these after, so a pile of
// old worktrees never crowds out a repository that sorts later.
const WORKTREE_CONTAINER = /^(.*\/\.[^/]+\/worktrees\/)[^/]+/;
export function worktreeContainer(path: string): string | null {
  return WORKTREE_CONTAINER.exec(path)?.[1] ?? null;
}

/** A stored path matches a prefix when it is that file or sits under that folder. */
export function pathMatchesPrefix(filePath: string, prefix: string): boolean {
  return filePath === prefix || filePath.startsWith(`${prefix}/`);
}

function basename(path?: string | null): string {
  if (!path) return "";
  const parts = path.split("/").filter(Boolean);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

/**
 * `repo:` names a repository as owner/repo (matched against the session's git
 * remote), as a bare repository name (the remote's last segment), or as the
 * checkout folder's name.
 */
export function repoMatchesConversation(
  conv: { git_remote_url?: string | null; git_root?: string | null; project_path?: string | null },
  repo: string,
): boolean {
  const slug = conv.git_remote_url ? normalizeRepoName(conv.git_remote_url) : "";
  if (slug && (slug === repo || slug.endsWith(`/${repo}`))) return true;
  if (repo.includes("/")) return false;
  return basename(conv.git_root) === repo || basename(conv.project_path) === repo;
}

export type AuthorLite = { _id: { toString(): string }; name?: string | null; email?: string | null; github_username?: string | null; hide_email?: boolean | null };

/**
 * The user ids an `author:` value names among the people whose sessions the
 * viewer can search. "me" is the viewer; anything else matches a name, email
 * or GitHub login by substring, the same rule as `cast search -m`.
 */
export function matchAuthorIds(users: AuthorLite[], value: string, viewerId: string): Set<string> {
  const v = value.toLowerCase();
  if (v === "me") return new Set([viewerId]);
  const ids = new Set<string>();
  for (const u of users) {
    // A part of an address its person hides finds nobody, or the search would spell it out letter by letter: only
    // the whole address matches, and a person's own is theirs to search by.
    const address = (u.email ?? "").toLowerCase();
    const addressMatches = address && (u.hide_email && u._id.toString() !== viewerId ? address === v : address.includes(v));
    const fields = [u.name, u.github_username].map((f) => (f ?? "").toLowerCase());
    if (addressMatches || fields.some((f) => f && f.includes(v))) ids.add(u._id.toString());
  }
  return ids;
}

/**
 * What an operator walk may spend and what it had to leave out. Convex caps a
 * function at 4096 index reads and 16 MiB, so every walk draws on one shared
 * count of reads, and anything cut short says so: a result that stops at a
 * budget is reported as a prefix of the answer, never as the whole of it.
 */
export class WalkBudget {
  private left: number;
  private bytesLeft: number;
  readonly truncated: string[] = [];
  constructor(reads: number, bytes = Infinity) {
    this.left = reads;
    this.bytesLeft = bytes;
  }
  /** Count the size of a document read; false once the byte budget is gone. */
  spendBytes(n: number): boolean {
    this.bytesLeft -= n;
    if (this.bytesLeft >= 0) return true;
    this.note("stopped at the search's read size budget; narrow with after:, before:, author: or a longer path");
    return false;
  }
  /** Spend n index reads; false once the budget is gone (and says so once). */
  spend(n = 1): boolean {
    if (this.left < n) {
      this.note("stopped at the search's read budget; narrow with after:, before:, author: or a longer path");
      return false;
    }
    this.left -= n;
    return true;
  }
  note(line: string): void {
    if (!this.truncated.includes(line)) this.truncated.push(line);
  }
}
