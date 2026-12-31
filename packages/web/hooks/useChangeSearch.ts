// The changes a query finds, from what the store holds of the open workspace. A whole `chg-N` this window does not hold is
// asked for by itself once the typing stops, so an old one, or one in another workspace the reader can open, is found by
// its id; and the `ct-N` of a task that only carried a change's run finds that change. The phone's search reads this
// through useObjectSearch: relative imports only.
import { useMemo } from "react";
import { changeRefOf, type CodeChangeRow } from "@codecast/shared/contracts/codeChange";
import { taskByRef } from "../lib/taskRef";
import { codeChangeInStore, type CodeChangeState } from "../lib/changes/inStore";
import { carriersOf, matchChanges, matchedBy } from "../lib/changes/searchChanges";
import { useInboxStore } from "../store/inboxStore";
import { useCodeChanges, useSyncCodeChange } from "./useCodeChanges";
import { useDebounce } from "./useDebounce";

const NONE: CodeChangeRow[] = [];
/** `chg-1361` typed is `chg-1`, `chg-13` and `chg-136` on the way: a query this still is a whole one. */
const STILL_MS = 300;

type TaskRow = { _id: string; short_id?: string; title?: string; carrier_of?: string };
const tasksNow = () => useInboxStore.getState().tasks as Record<string, TaskRow>;

/** The change a whole `ct-N` carried, read once per query: a search is typed, not watched. */
const carriedBy = (query: string): string | null => (/^ct-[a-z0-9]+$/i.test(query) ? taskByRef(tasksNow(), query.toLowerCase())?.carrier_of ?? null : null);

export function useChangeSearch(query: string, cap: number): CodeChangeRow[] {
  const q = query.trim();
  const rows = useCodeChanges();
  const ref = useMemo(() => changeRefOf(q) ?? carriedBy(q), [q]);
  const named = useInboxStore((s) => (ref ? codeChangeInStore(s as unknown as CodeChangeState, ref) : undefined));
  const still = useDebounce(ref, STILL_MS);
  useSyncCodeChange(ref && ref === still && !named ? ref : null);
  return useMemo(() => {
    if (q.length < 2) return NONE;
    const found = matchChanges(rows, q, cap, carriersOf(tasksNow()));
    return named ? [named, ...found.filter((c) => c._id !== named._id)].slice(0, cap) : found;
  }, [q, rows, named, cap]);
}

/** What of a found change the query matched, when its title and id do not show it. Read as the query is, once. */
export const changeMatchedBy = (change: CodeChangeRow, query: string): string | null => matchedBy(change, query, carriersOf(tasksNow()));
