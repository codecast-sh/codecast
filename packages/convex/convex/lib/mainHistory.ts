// A repository's default branch as GitHub lists it, for reading main back (deployTargets.backfill, mainReadback.ts):
// the commits, their order in git, and the slices they are written in.
import { v } from "convex/values";
import { sameSha } from "@codecast/shared/contracts/deployTargets";

export async function gh(token: string, path: string): Promise<any | null> {
  const res = await fetch(`https://api.github.com${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  return res.ok ? await res.json() : null;
}

export type MainCommit = { sha: string; message: string; author_name: string; author_email: string; author_login?: string; at: number; files?: string[] };

/**
 * Listed commits, newest first, in git's order, oldest first: each after all its parents, and what a merge brought
 * right before the merge. GitHub lists by date, and a rebased or merged commit can be dated before the one under it.
 */
export function gitOrder<C extends { sha: string; parents?: Array<{ sha: string }> }>(listed: C[]): C[] {
  const bySha = new Map(listed.map((c) => [c.sha, c]));
  const seen = new Set<string>();
  const out: C[] = [];
  const walk = (tip: C) => {
    const stack = [{ c: tip, next: 0 }];
    seen.add(tip.sha);
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const parent = top.c.parents?.[top.next++];
      if (!parent) { out.push(top.c); stack.pop(); continue; }
      const c = bySha.get(parent.sha);
      if (c && !seen.has(c.sha)) { seen.add(c.sha); stack.push({ c, next: 0 }); }
    }
  };
  // The branch's head reaches them all, unless the list was cut between a commit and its parent: that parent goes first.
  const rest: C[] = [];
  for (const c of listed) if (!seen.has(c.sha)) { const from = out.length; walk(c); if (from) rest.unshift(...out.splice(from)); }
  return [...rest, ...out];
}

export function mainCommitOf(c: any, files?: string[]): MainCommit {
  const at = Date.parse(c.commit?.committer?.date ?? c.commit?.author?.date ?? "");
  return {
    sha: c.sha,
    message: String(c.commit?.message ?? ""),
    author_name: String(c.commit?.author?.name ?? "Unknown"),
    author_email: String(c.commit?.author?.email ?? ""),
    ...(c.author?.login ? { author_login: c.author.login } : {}),
    at: Number.isFinite(at) ? at : Date.now(),
    ...(files ? { files } : {}),
  };
}

/** The files a commit changed, as GitHub tells them; undefined when it does not. */
export async function filesOf(token: string, repository: string, sha: string): Promise<string[] | undefined> {
  const full = await gh(token, `/repos/${repository}/commits/${sha}`);
  return Array.isArray(full?.files) ? full.files.map((f: any) => String(f.filename)).slice(0, 300) : undefined;
}

/** Commits of main in git's order, and what stands around them there: the commit before the first, the next one on record after the last, and how many of those between are not. */
export type MainSlice<C> = { commits: C[]; prev?: string; next?: string; left?: number };

export const mainCommitValidator = v.object({ sha: v.string(), message: v.string(), author_name: v.string(), author_email: v.string(), author_login: v.optional(v.string()), at: v.number(), files: v.optional(v.array(v.string())) });
/** A slice of main and what stands around it, as a function takes them. */
export const mainSliceArgs = { commits: v.array(mainCommitValidator), prev: v.optional(v.string()), next: v.optional(v.string()), left: v.optional(v.number()) };

/** Main's commits in slices small enough to write in one transaction. `placed`: those already on record in main's order. */
export function slicesOf<C extends { sha: string }>(ordered: C[], placed: ReadonlySet<string>, size = 25): MainSlice<C>[] {
  const out: MainSlice<C>[] = [];
  for (let i = 0; i < ordered.length; i += size) {
    const end = Math.min(i + size, ordered.length);
    const next = ordered.findIndex((c, n) => n >= end && placed.has(c.sha));
    out.push({ commits: ordered.slice(i, end), ...(i ? { prev: ordered[i - 1]!.sha } : {}), ...(next < 0 ? {} : { next: ordered[next]!.sha }), left: (next < 0 ? ordered.length : next) - end });
  }
  return out;
}

/**
 * Where a commit read back goes in main's order: after the commit before it (`last`), at its own time when that is
 * later, and before the next one on record (`next`), leaving room for the `left` others that belong in between. A
 * commit's own time is not its place: main's order is by push, which comes later (stampMainOrder).
 */
export function placeBetween(last: number, next: number | undefined, left: number, at: number): number {
  if (next === undefined) return Math.max(last + 1, at);
  // Two on record the wrong way round: right after the one it follows.
  if (next <= last) return last + 1;
  const latest = next - 1 - left;
  return last + 1 <= latest ? Math.min(Math.max(last + 1, at), latest) : last + (next - last) / (left + 2);
}

/** Where a listed commit stands, by a deploy's sha, which may be a short one. */
export const indexOfSha = (listed: Array<{ sha: string }>, sha: string): number => listed.findIndex((c) => sameSha(c.sha, sha));
