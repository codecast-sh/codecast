// The Answered view past its live week. The Team feed (useSyncTeamDecisions)
// holds the last week of answers; older ones are read on demand, a page at a
// time, newest first (convex decisionTeamList.listAnsweredPage), and found by
// their words (searchAnswered). Both land in sessionDecisions stamped with the
// workspace, so the feed paints them from the store like any other row. Each
// older page answers for the range of answer times it read: a row the store
// holds there that the page did not send (no longer readable, reopened) goes.
// What they read is held for this window (lib/decisions/answeredHeld), so the
// live team feed, which drops every other answer past its week, leaves it.
// The walk and a search's hits are this window's: they reset with the
// workspace and the words.
import { useCallback, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import { ANSWERED_WINDOW_MS } from "@codecast/shared/contracts/answeredWindow";
import { useInboxStore, type SessionDecisionItem } from "../store/inboxStore";
import { useDebounce } from "./useDebounce";
import { holdAnswersSince, holdOlderAnswers } from "../lib/decisions/answeredHeld";
import { useWatchEffect } from "./useWatchEffect";

/** Answers one read brings, back in time or for a search. */
const PAGE = 25;
/** Fewest letters a search sends to the server; shorter words still match what the store holds. */
const MIN_SEARCH = 2;

const answeredAt = (d: SessionDecisionItem) => d.resolved_at ?? d.created_at;

type Page = { page: SessionDecisionItem[]; isDone: boolean; continueCursor: string; reached?: number | null };

/** What an older page vouches for: the workspace's answered rows from just after the oldest answer it read up to where
 *  the last page stopped; the last page vouches for everything older. Every answer it reads is past the queue feed's day,
 *  so one the viewer was asked (in_queue) is this page's too (contracts/answeredWindow). */
export function olderPageScope(workspace: string, upper: { at: number; inclusive: boolean }, res: Pick<Page, "isDone" | "reached">) {
  const lower = res.isDone ? -Infinity : res.reached ?? upper.at;
  return (r: SessionDecisionItem) => {
    if (r.team_workspace !== workspace || r.status !== "answered") return false;
    const at = answeredAt(r);
    return at > lower && (at < upper.at || (upper.inclusive && at === upper.at));
  };
}

const CLOCK_OVERLAP_MS = 60 * 60 * 1000;

type Walk = { workspace: string; before: number; cursor: string | null; upper: { at: number; inclusive: boolean }; done: boolean; loading: boolean; failed: boolean };

const freshWalk = (workspace: string): Walk => {
  // Held for the whole walk, so every page continues the same read; the live week starts here. What ages out of the
  // week from here on stays held for this window, so the live feed's moving edge leaves no answer neither reads.
  // An hour inside the week: the live feed's edge is the server's clock, this one the browser's, and a clock running
  // behind would leave the answers between the two in neither read. A card both reads bring is one row by its id.
  const before = Date.now() - ANSWERED_WINDOW_MS + CLOCK_OVERLAP_MS;
  holdAnswersSince(workspace, before);
  return { workspace, before, cursor: null, upper: { at: before, inclusive: false }, done: false, loading: false, failed: false };
};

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
    convex.query(api.decisionTeamList.listAnsweredPage, { workspace: w.workspace, before: w.before, paginationOpts: { numItems: PAGE, cursor: w.cursor } })
      .then((res: Page) => {
        if (current.current !== loading) return; // the workspace changed while it read
        holdOlderAnswers(res.page.map((r) => String(r._id)));
        useInboxStore.getState().syncTable("sessionDecisions", res.page, { isDelta: true, pruneAbsentScope: olderPageScope(w.workspace, w.upper, res) });
        const upper = res.isDone || res.reached == null ? w.upper : { at: res.reached, inclusive: true };
        put({ ...w, cursor: res.continueCursor, upper, done: res.isDone, loading: false });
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
    reachedBack: !w || w.done ? -Infinity : w.upper.at,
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
      .then((res: Page) => {
        if (current.current !== loading) return; // other words were typed while it read
        holdOlderAnswers(res.page.map((r) => String(r._id)));
        if (res.page.length) useInboxStore.getState().syncTable("sessionDecisions", res.page, { isDelta: true });
        put({ ...s, ids: new Set([...s.ids, ...res.page.map((r) => String(r._id))]), cursor: res.continueCursor, done: res.isDone, loading: false, failed: false });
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
