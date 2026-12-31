// The change that holds a pull request or a commit (docs/architecture/changes.md CH13), from the changes the store holds.
// The list feeds every open change and the newest landed ones; for an older pull request the run that carried it names
// its change, and for an older commit the server does (useSyncLandedAs). Null when nothing held names one, and the page
// then says what it always has. One pass over the list is shared by every caller: the functions below are module-level.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { LANDED_AS_MAX, type CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { codeChangeOpen, codeChangeReserved } from "../lib/changes/record";
import { activeWorkspaceKeyOf } from "../lib/workspaceScope";
import { useInboxStore } from "../store/inboxStore";
import { useCollectionRows } from "./useCollectionRows";
import { useSyncCollection } from "./useSyncCollection";

const api = _api as any;
const pullKey = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;
const hasPull = (c: CodeChangeRow) => !!c.pr_number && !!c.repository && !codeChangeReserved(c);
const hasLanded = (c: CodeChangeRow) => !!c.landed_sha || !!c.landed_shas?.length;
const pullSig = (c: CodeChangeRow) => `${c.pr_number}|${c.workspace}|${c.title}|${c.landed_at ?? c.closed_at ?? ""}`;
const landedSig = (c: CodeChangeRow) => `${c.landed_sha ?? ""}|${c.landed_shas?.length ?? 0}|${c.workspace}|${c.title}`;

/** Two changes may hold one pull request or one commit, one to a workspace: the workspace on screen speaks, its open one first, then its newest. */
function firstOf(rows: ReadonlyArray<CodeChangeRow>, workspace: string | null): CodeChangeRow | null {
  const here = rows.filter((c) => c.workspace === workspace);
  const first = (a: CodeChangeRow, b: CodeChangeRow) => Number(codeChangeOpen(b)) - Number(codeChangeOpen(a)) || b.created_at - a.created_at;
  return [...(here.length ? here : rows)].sort(first)[0] ?? null;
}

/** Reader: the changes that hold a pull request, by `owner/name#N` (lowercased). `of`: the page's own workspace, when it is not the active one. */
export function useChangesByPull(of?: string | null): ReadonlyMap<string, CodeChangeRow> {
  const rows = useCollectionRows<CodeChangeRow>("codeChanges", { where: hasPull, sig: pullSig });
  const active = useInboxStore((s) => activeWorkspaceKeyOf(s as any));
  const workspace = of ?? active;
  return useMemo(() => {
    const groups = new Map<string, CodeChangeRow[]>();
    for (const c of rows) {
      const key = pullKey(c.repository!, c.pr_number!);
      groups.set(key, [...(groups.get(key) ?? []), c]);
    }
    return new Map([...groups].map(([key, list]) => [key, firstOf(list, workspace)!]));
  }, [rows, workspace]);
}

export const changeOfPull = (byPull: ReadonlyMap<string, CodeChangeRow>, repository: string | null | undefined, number: number | null | undefined): CodeChangeRow | null =>
  (repository && number ? byPull.get(pullKey(repository, number)) : undefined) ?? null;

/** Reader: `chg-N` of a pull request's change. `run`: the run that carried it, which names a change the store does not hold. */
export function usePullChange(repository: string | null | undefined, number: number | null | undefined, run?: { change_short_id?: string | null } | null): string | null {
  return changeOfPull(useChangesByPull(), repository, number)?.short_id ?? run?.change_short_id ?? null;
}

const SHORT = 7;
const NO_SHAS: ReadonlyArray<string> = [];
const sameSha = (a: string, b: string) => { const n = Math.min(a.length, b.length); return n >= SHORT && a.slice(0, n) === b.slice(0, n); };

export type ChangeOfCommit = (sha: string, repository?: string | null) => CodeChangeRow | null;

/** Pure: the change whose landing holds a commit, by the first seven of its sha; `workspace` speaks where several do. */
export function indexLanded(rows: ReadonlyArray<CodeChangeRow>, workspace: string | null = null): ChangeOfCommit {
  const bySha = new Map<string, Array<{ sha: string; change: CodeChangeRow }>>();
  for (const change of rows) {
    for (const raw of new Set([change.landed_sha, ...(change.landed_shas ?? [])])) {
      if (!raw || raw.length < SHORT) continue;
      const sha = raw.toLowerCase();
      bySha.set(sha.slice(0, SHORT), [...(bySha.get(sha.slice(0, SHORT)) ?? []), { sha, change }]);
    }
  }
  return (sha, repository) => {
    const want = sha.toLowerCase();
    const held = (bySha.get(want.slice(0, SHORT)) ?? []).filter((x) => sameSha(x.sha, want) && (!repository || !x.change.repository || x.change.repository === repository.toLowerCase()));
    return firstOf(held.map((x) => x.change), workspace);
  };
}

/** Reader: the change a commit on main landed as. `workspace`: the page's own, when it is not the active one. */
export function useLandedChanges(workspace?: string | null): ChangeOfCommit {
  const rows = useCollectionRows<CodeChangeRow>("codeChanges", { where: hasLanded, sig: landedSig });
  const active = useInboxStore((s) => activeWorkspaceKeyOf(s as any));
  const speaks = workspace ?? active;
  return useMemo(() => indexLanded(rows, speaks), [rows, speaks]);
}

/** What the server said of a set of commits. `asked`: it was asked about this one, and answered. */
export type LandedAsRead = { state: "loading" | "read" | "failed"; asked: (sha: string) => boolean };

/**
 * Feeder: the changes these commits landed as, past what the list holds. Only a `read` answer says that a commit it was
 * asked about is in no change: before one, and from a server that cannot say, the store alone leaves that open.
 */
export function useSyncLandedAs(repository: string | null | undefined, shas: ReadonlyArray<string>): LandedAsRead {
  // A landing is stored by its whole sha: a cut one could only be answered "none".
  const key = repository ? [...new Set(shas.filter((s) => s.length === 40).map((s) => s.toLowerCase()))].slice(0, LANDED_AS_MAX).sort().join(",") : "";
  const args = useMemo(() => (key ? { repository: repository!, shas: key.split(",") } : ("skip" as const)), [repository, key]);
  const feed = useSyncCollection("codeChanges", api.codeChanges.landedAs, args);
  const state = !key ? "read" : feed.error ? "failed" : feed.ready ? "read" : "loading";
  return useMemo(() => {
    const set = new Set(key.split(","));
    return { state, asked: (sha) => state === "read" && set.has(sha.toLowerCase()) };
  }, [state, key]);
}

/** Reader: `chg-N` of a commit's change: the one it landed as, else its pull request's. A commit the store cannot place is asked for. */
export function useCommitChange(repository: string | null | undefined, sha: string | null | undefined, pr?: number | null): string | null {
  const landed = useLandedChanges();
  const byPull = useChangesByPull();
  const held = repository && sha ? landed(sha, repository) : null;
  useSyncLandedAs(repository, !held && sha ? [sha] : NO_SHAS);
  if (!repository || !sha) return null;
  return (held ?? changeOfPull(byPull, repository, pr))?.short_id ?? null;
}
