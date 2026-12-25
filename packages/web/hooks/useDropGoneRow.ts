import { useInboxStore } from "../store/inboxStore";
import { noteEvictedRows } from "../store/idbCollectionDiff";
import { useWatchEffect } from "./useWatchEffect";

/** Drop one cached row, from the store and its disk copy, once the server has
 *  answered that this reader has none (a deleted or unshared session). For a
 *  delta collection fed one row at a time, where an absent row says nothing.
 *  Relative imports only: useRecap uses this, and the phone will too. */
export function useDropGoneRow(key: string, id: string | undefined, gone: boolean): void {
  useWatchEffect(() => {
    if (!gone || !id) return;
    const st = useInboxStore.getState() as any;
    if (!st[key]?.[id]) return;
    if (st.syncRole === "host") noteEvictedRows(key, [id]);
    st.dropRows(key, [id]);
  }, [key, gone, id]);
}
