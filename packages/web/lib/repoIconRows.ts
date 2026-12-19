// Which repo icon a session's tile draws, from the `userRepoIcons` rows the
// store holds (store/repoIconsSlice). PURE: the hook that reads the store is
// hooks/useRepoIcon. The store holds the viewer's own rows, so the viewer's row
// for the repo is the one that speaks; the owner's and any other row rank after
// it in case the server ever sends more. A row that says letter, or holds no
// guess, draws nothing: the tile stays as it was.
import { normalizeGitRemote } from "@codecast/shared/contracts/gitRemote";
import { repoIconView, type RepoIconView } from "@codecast/shared/contracts/repoIcon";
import type { UserRepoIconRow } from "../store/repoIconsSlice";

/** The wake signature of one row: what a tile draws (the choice and the guess's storage id). */
export const repoIconRowSig = (r: UserRepoIconRow): string => `${r.user_id}|${r.repo_key}|${r.choice}|${r.guess_image ?? ""}`;

/** The rows that can speak for a repo, by key. */
export function repoIconIndex(rows: readonly UserRepoIconRow[]): Map<string, UserRepoIconRow[]> {
  const out = new Map<string, UserRepoIconRow[]>();
  for (const row of rows) {
    const list = out.get(row.repo_key);
    if (list) list.push(row); else out.set(row.repo_key, [row]);
  }
  return out;
}

/** The icon to draw for a repo, or null for the plain tile. */
export function repoIconFor(
  index: ReadonlyMap<string, readonly UserRepoIconRow[]>,
  repoKey: string | null,
  ownerId: string | null | undefined,
  viewerId: string | null | undefined,
): Exclude<RepoIconView, { kind: "letter" }> | null {
  const rows = repoKey ? index.get(repoKey) : undefined;
  if (!rows?.length) return null;
  const rank = (r: UserRepoIconRow): number => (viewerId && String(r.user_id) === String(viewerId) ? 0 : ownerId && String(r.user_id) === String(ownerId) ? 1 : 2);
  const row = [...rows].sort((a, b) => rank(a) - rank(b) || String(a.user_id).localeCompare(String(b.user_id)))[0];
  const view = repoIconView(row);
  return view.kind === "letter" ? null : view;
}

/** A session row's repo key: its origin remote, normalized. */
export const repoKeyOfSession = (row: { git_remote_url?: unknown }): string | null =>
  typeof row.git_remote_url === "string" ? normalizeGitRemote(row.git_remote_url) : null;
