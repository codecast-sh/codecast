// The changes list's filters (docs/architecture/changes.md CH13) as the address names them, else as the reader last chose
// in this workspace. A switch of workspace lets the address's go with it: they name the other one's repositories and tasks.
import { useCallback, useMemo, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useInboxStore } from "../store/inboxStore";
import { LIST_PARAMS, effectiveFilters, filterParams, filtersOf, filtersPage, type ChangeListFilters as Filters } from "../lib/changes/listGroups";
import { rememberFilters, useRememberedFilters } from "../lib/rememberedFilters";
import { activeWorkspaceKeyOf } from "../lib/workspaceScope";
import { useWatchEffect } from "./useWatchEffect";

/** The filters the page opens with, and how to change them: the address moves in place, never a step to go back over. */
export function useChangeListFilters(): [Filters, (next: Filters) => void] {
  const params = useSearchParams();
  const workspace = useInboxStore(activeWorkspaceKeyOf) as string | null;
  const page = filtersPage(workspace);
  const router = useRouter();
  const pathname = usePathname();
  const address = params?.toString() ?? "";
  // The workspace the address was opened in: known a moment after the page is, and that is no switch.
  const [of, setOf] = useState(workspace);
  if (!of && workspace) setOf(workspace);
  // Until the address has moved on from the one the last workspace left, it names that one's filters.
  const left = !!of && !!workspace && of !== workspace;
  const named = useMemo(() => {
    const own = new URLSearchParams(address);
    if (left) for (const k of LIST_PARAMS) own.delete(k);
    return own;
  }, [address, left]);
  const opened = useRememberedFilters(page, LIST_PARAMS, named);
  const query = opened.toString();
  useWatchEffect(() => {
    if (!left) return;
    if (query !== address) router.replace(`${pathname}${query ? `?${query}` : ""}`, { scroll: false });
    else setOf(workspace);
  }, [left, query, address, pathname, router, workspace]);
  const filters = useMemo(() => effectiveFilters(filtersOf(opened), !!workspace?.startsWith("user:")), [opened, workspace]);
  const set = useCallback((next: Filters) => {
    const values = filterParams(next);
    rememberFilters(page, values);
    const query = new URLSearchParams(address);
    for (const [k, v] of Object.entries(values)) v === null ? query.delete(k) : query.set(k, v);
    const qs = query.toString();
    router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
  }, [address, page, pathname, router]);
  return [filters, set];
}
