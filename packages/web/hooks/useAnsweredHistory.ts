// The Answered view past its live rows. The Team feed (useSyncTeamDecisions)
// holds the last week of answers, or its newest ones up to a cap; older ones are read on demand, a page at a
// time, newest first (convex decisionTeamList.listAnsweredPage), and found by
// their words (searchAnswered). Both land in sessionDecisions stamped with the
// workspace, so the feed paints them from the store like any other row. Each
// older page answers for the rows it sent and the range of answer times it
// scanned (lib/decisions/answeredReads). What they read is held for this window
// (lib/decisions/answeredHeld), so the live team feed, which drops every other
// answer past its week, leaves it.
// The walk and a search's hits are this window's, and the signed-in account's:
// they reset with the workspace, the words and the account, and a read that
// comes back to another account, or after the view closed, is dropped before it
// touches the store.
import { useCallback, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { useDebounce } from "./useDebounce";
import { useWatchEffect } from "./useWatchEffect";
import { useInboxStore } from "../store/inboxStore";
import { accountEpochOf } from "./useBootstrapCollection";
import { type AnsweredPage, type AnsweredWalk, applyOlderPage, applySearchPage, olderPageArgs, startWalk, walkReachedBack } from "../lib/decisions/answeredReads";

/** Answers one read brings, back in time or for a search. */
const PAGE = 25;
/** Fewest letters a search sends to the server; shorter words still match what the store holds. */
const MIN_SEARCH = 2;

type History = { workspace: string; account: string; walk: AnsweredWalk | null; loading: boolean; failed: boolean };

const accountNow = () => accountEpochOf(useInboxStore.getState());

/** Walk the workspace's answers back from where its live rows end to its first, a page each call. `reach` is how far back
 *  the live rows go (lib/decisions/answeredReads, liveReach): Infinity when nothing says, null while the feed has yet to
 *  answer, which the walk waits for. */
export function useAnsweredHistory(workspace: string | null, reach: number | null): {
  loadOlder: () => void;
  done: boolean;
  loading: boolean;
  failed: boolean;
  /** How far back the walk has read: an answer from here on is part of an unbroken run back from today. */
  reachedBack: number;
} {
  const convex = useConvex();
  const account = useInboxStore(accountEpochOf);
  const [history, setHistory] = useState<History | null>(null);
  const current = useRef<History | null>(null);
  const put = (h: History | null) => { current.current = h; setHistory(h); };
  useWatchEffect(() => {
    put(workspace ? { workspace, account, walk: null, loading: false, failed: false } : null);
    return () => { current.current = null; };
  }, [workspace, account]);

  const loadOlder = useCallback(() => {
    const h = current.current;
    if (!h || h.loading || h.walk?.done || h.account !== accountNow()) return;
    if (!h.walk && reach === null) return;
    const walk = h.walk ?? startWalk(h.workspace, Date.now(), reach ?? Infinity);
    const loading = { ...h, walk, loading: true, failed: false };
    put(loading);
    // Still this read's to answer: the same workspace and account, and the view open.
    const mine = () => current.current === loading && loading.account === accountNow();
    convex.query(api.decisionTeamList.listAnsweredPage, olderPageArgs(walk, PAGE))
      .then((res: AnsweredPage) => { if (mine()) put({ ...loading, walk: applyOlderPage(walk, res), loading: false }); })
      .catch((err: unknown) => {
        console.error("[answeredHistory] an older page failed", err);
        if (mine()) put({ ...loading, loading: false, failed: true });
      });
  }, [convex, reach]);

  // No workspace, nothing to read: the store's rows are all there is.
  if (!workspace) return { loadOlder, done: true, loading: false, failed: false, reachedBack: -Infinity };
  const h = history && history.workspace === workspace && history.account === account ? history : null;
  return {
    loadOlder,
    done: h?.walk?.done ?? false,
    // Waiting for the live feed counts as loading, so the reader's end of the list asks again once it has answered.
    loading: !h || h.loading || (!h.walk && reach === null),
    failed: h?.failed ?? false,
    reachedBack: h?.walk ? walkReachedBack(h.walk) : Infinity,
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
  const account = useInboxStore(accountEpochOf);
  const key = workspace && q.length >= MIN_SEARCH ? [account, workspace, q].join("\u0000") : "";
  const [search, setSearch] = useState<Search | null>(null);
  const current = useRef<Search | null>(null);
  const put = (s: Search | null) => { current.current = s; setSearch(s); };

  const read = useCallback((s: Search) => {
    const [asker, ws, words] = s.key.split("\u0000");
    const loading = { ...s, loading: true, failed: false };
    put(loading);
    // Still this search's to answer: the same words and account, and the view open.
    const mine = () => current.current === loading && asker === accountNow();
    convex.query(api.decisionTeamList.searchAnswered, { workspace: ws, query: words, paginationOpts: { numItems: PAGE, cursor: s.cursor } })
      .then((res: AnsweredPage) => {
        if (!mine()) return;
        put({ ...s, ids: new Set([...s.ids, ...applySearchPage(res)]), cursor: res.continueCursor, done: res.isDone, loading: false, failed: false });
      })
      .catch((err: unknown) => {
        console.error("[answeredSearch] search failed", err);
        if (mine()) put({ ...s, loading: false, failed: true });
      });
  }, [convex]);

  useWatchEffect(() => {
    if (!key) { put(null); return; }
    read({ key, ids: new Set(), cursor: null, done: false, loading: false, failed: false });
    return () => { current.current = null; };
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
