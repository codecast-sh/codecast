// A repo's icon for a tile: read from the store's `userRepoIcons`, never from a
// query of its own (the feeder is useSyncUserRepoIcons, mounted once by the
// sync host). Every tile shares one wake signature over the (few) rows, so a
// write to an icon wakes the tiles and nothing else does.
import { useMemo } from "react";
import type { RepoIconView } from "@codecast/shared/contracts/repoIcon";
import { useCollectionRows } from "./useCollectionRows";
import { useInboxStore } from "../store/inboxStore";
import type { UserRepoIconRow } from "../store/repoIconsSlice";
import { repoIconFor, repoIconIndex, repoIconRowSig, repoKeyOfSession } from "../lib/repoIconRows";

/** Every repo icon row the viewer holds, keyed by repo. */
export function useRepoIconIndex(): ReadonlyMap<string, readonly UserRepoIconRow[]> {
  const rows = useCollectionRows<UserRepoIconRow>("userRepoIcons", { sig: repoIconRowSig });
  return useMemo(() => repoIconIndex(rows), [rows]);
}

/** The icon a session's tile draws, or null for the plain tile. */
export function useRepoIconView(row: { git_remote_url?: unknown; user_id?: unknown }): Exclude<RepoIconView, { kind: "letter" }> | null {
  const index = useRepoIconIndex();
  const viewerId = useInboxStore((s) => s.currentUser?._id);
  const key = repoKeyOfSession(row);
  const owner = typeof row.user_id === "string" ? row.user_id : null;
  return useMemo(() => repoIconFor(index, key, owner, viewerId ? String(viewerId) : null), [index, key, owner, viewerId]);
}
