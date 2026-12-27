// The Answered view past its live week. The Team feed (useSyncTeamDecisions)
// holds the last week of answers; older ones are read on demand, a page at a
// time, newest first (convex decisionTeamList.listAnsweredPage), and found by
// their words (searchAnswered). Both land in sessionDecisions stamped with the
// workspace, so the feed paints them from the store like any other row. Each
// older page answers for the rows it sent and the range of answer times it
// scanned (lib/decisions/answeredReads). What they read is held for this window
// (lib/decisions/answeredHeld), so the live team feed, which drops every other
// answer past its week, leaves it.
// The walk and a search's hits are this window's: they reset with the
// workspace and the words.
import { useCallback, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useDebounce } from "./useDebounce";
import { useWatchEffect } from "./useWatchEffect";
import { type AnsweredPage, type AnsweredWalk, applyOlderPage, applySearchPage, olderPageArgs, startWalk, walkReachedBack } from "../lib/decisions/answeredReads";

/** Answers one read brings, back in time or for a search. */
const PAGE = 25;
/** Fewest letters a search sends to the server; shorter words still match what the store holds. */
const MIN_SEARCH = 2;

type Walk = AnsweredWalk & { loading: boolean; failed: boolean };

const freshWalk = (workspace: string): Walk => ({ ...startWalk(workspace, Date.now()), loading: false, failed: false });

/** Walk the workspace's answers back from the live week to its first, a page each call. */
export function useAnsweredHistory(workspace: string | null): {
  loadOlder: () => void;
  done: boolean;
  loading: boolean;
  failed: boolean;
  /** How far back the walk has read: an answer from here on is part of an unbroken run back from today. */
  reachedBack: number;
} {
  const convex = useConvex();
  const [walk, setWalk] = useState<Walk | null>(() => (workspace ? freshWalk(workspace) : null));
  const current = useRef<Walk | null>(walk);
  const put = (w: Walk | null) => { current.current = w; setWalk(w); };
  useWatchEffect(() => { if (current.current?.workspace !== (workspace ?? undefined)) put(workspace ? freshWalk(workspace) : null); }, [workspace]);

  const loadOlder = useCallback(() => {
    const w = current.current;
    if (!w || w.loading || w.done) return;
    const loading = { ...w, loading: true, failed: false };
    put(loading);
    convex.query(api.decisionTeamList.listAnsweredPage, olderPageArgs(w, PAGE))
      .then((res: AnsweredPage) => {
        if (current.current !== loading) return; // the workspace changed while it read
        put({ ...applyOlderPage(w, res), loading: false, failed: false });
      })
      .catch((err: unknown) => {
        console.error("[answeredHistory] an older page failed", err);
        if (current.current === loading) put({ ...w, loading: false, failed: true });
      });
  }, [convex]);

  // No workspace, nothing to read: the store's rows are all there is.
  const w = walk && walk.workspace === workspace ? walk : null;
  return {
    loadOlder,
    done: workspace ? w?.done ?? false : true,
    loading: w?.loading ?? false,
    failed: w?.failed ?? false,
    reachedBack: walkReachedBack(w),
  };
}

type Search = { key: string; ids: ReadonlySet<string>; cursor: string | null; done: boolean; loading: boolean; failed: boolean };

/** Search the workspace's answered cards by their words. `hits` are the cards the server found for the words now typed;
 *  `more` reads the next page of them, or tries a failed read again. */
export function useAnsweredSearch(workspace: string | null): {
  setQuery: (q: string) => void;
  typed: string;
  hits: ReadonlySet<string>;
  more: () => void;
  done: boolean;
  loading: boolean;
  failed: boolean;
  pendingFor: (typed: string) => boolean;
} {
  const convex = useConvex();
  const [typed, setQuery] = useState("");
  const q = useDebounce(typed.trim(), 250);
  const key = workspace && q.length >= MIN_SEARCH ? `${workspace}\u0000${q}` : "";
  const [search, setSearch] = useState<Search | null>(null);
  const current = useRef<Search | null>(null);
  const put = (s: Search | null) => { current.current = s; setSearch(s); };

  const read = useCallback((s: Search) => {
    const [ws, words] = s.key.split("\u0000");
    const loading = { ...s, loading: true, failed: false };
    put(loading);
    convex.query(api.decisionTeamList.searchAnswered, { workspace: ws, query: words, paginationOpts: { numItems: PAGE, cursor: s.cursor } })
      .then((res: AnsweredPage) => {
        if (current.current !== loading) return; // other words were typed while it read
        put({ ...s, ids: new Set([...s.ids, ...applySearchPage(res)]), cursor: res.continueCursor, done: res.isDone, loading: false, failed: false });
      })
      .catch((err: unknown) => {
        console.error("[answeredSearch] search failed", err);
        if (current.current === loading) put({ ...s, loading: false, failed: true });
      });
  }, [convex]);

  useWatchEffect(() => {
    if (!key) { put(null); return; }
    read({ key, ids: new Set(), cursor: null, done: false, loading: false, failed: false });
  }, [key, read]);

  const more = useCallback(() => {
    const s = current.current;
    if (s && !s.loading && !s.done) read(s);
  }, [read]);

  const live = search && search.key === key ? search : null;
  const pendingFor = useCallback(
    (words: string) => words.trim().length >= MIN_SEARCH && (words.trim() !== q || !live || (live.loading && live.ids.size === 0)),
    [q, live],
  );
  return { setQuery, typed, hits: live?.ids ?? EMPTY, more, done: !key || (live?.done ?? false), loading: live?.loading ?? false, failed: live?.failed ?? false, pendingFor };
}

const EMPTY: ReadonlySet<string> = new Set();
