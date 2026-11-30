// A commit's CI (ours beside GitHub's): ciVerdicts.show fed into the `commitCi` collection, read back from the store.
// Live: the query re-answers each time the runner re-records an unfinished run. Capped like the detail collections
// (lib/detailRows): every reader pins its row.
import { useMemo } from "react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { cachedAt, pinDetailRows } from "../lib/detailRows";
import { commitCiKey, type CommitCiRow, type CommitCiRun } from "../lib/ci/commitCi";
import { useSyncCollection } from "./useSyncCollection";
import { useWatchEffect } from "./useWatchEffect";

const api = _api as any;

/** How one commit's answer lands: one row under the key asked for, the whole truth about that commit. */
export function commitCiFeed(key: string, repository: string, sha: string) {
  return {
    select: (data: { repository: string; sha: string | null; runs: CommitCiRun[] } | null) => {
      const held = useInboxStore.getState().commitCi?.[key] as CommitCiRow | undefined;
      return data ? [{ _id: key, repository, sha: data.sha ?? sha.toLowerCase(), runs: data.runs, _cachedAt: cachedAt(held, Date.now()) }] : [];
    },
    dropAbsent: (row: { _id: string }) => row._id === key,
  };
}

/** One commit's CI, and whether the server has answered for it since this surface mounted. */
export function useCommitCi(repository: string | null | undefined, sha: string | null | undefined): { row: CommitCiRow | undefined; ready: boolean; error: boolean } {
  const key = repository && sha ? commitCiKey(repository, sha) : null;
  const opts = useMemo(() => (key ? commitCiFeed(key, repository!, sha!) : undefined), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const { ready, error } = useSyncCollection("commitCi", api.ciVerdicts.show, key ? { repository, sha } : "skip", opts);
  useWatchEffect(() => (key ? pinDetailRows("commitCi", [key]) : undefined), [key]);
  const row = useInboxStore((s) => (key ? (s.commitCi?.[key] as CommitCiRow | undefined) : undefined));
  return { row, ready: !key || ready || !!error, error: !!error };
}
