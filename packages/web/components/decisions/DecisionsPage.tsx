"use client";
// The Decisions page: one home for every decision. Mine is what the viewer
// owns, escalated and blocking first; Team is every open decision of the
// workspace with its owner, Unassigned a group of its own; Unassigned,
// Escalated and Answered are the same list cut another way. Mine also keeps
// the cards (stacks, scopes, "Waiting in a terminal"). /decisions/<id> is the
// one place a decision is read and answered. Its address says what is beside it
// (lib/decisions/decisionSet): nothing for a decision opened from a link, the
// named decisions for a set, this list for a row opened here. Team carries the
// admins' area controls: Change areas and Share out (DecisionAreas).
import { useCallback, useMemo, type ReactNode } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { BookOpen, LayoutList, Newspaper, Rows3 } from "lucide-react";
import { DetailSplitLayout } from "../DetailSplitLayout";
import { ErrorBoundary } from "../ErrorBoundary";
import { SegmentedToggle } from "../SegmentedToggle";
import { useDecisionQueue } from "../../hooks/useDecisionQueue";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { DecisionQueueList } from "./DecisionQueueList";
import { DecisionDocument } from "./DecisionDocument";
import { DecisionList } from "./DecisionList";
import { DecisionSetList } from "./DecisionSetList";
import { matchesDecisionSearch } from "../../lib/decisions/decisionSearchText";
import { answeredInView } from "../../lib/decisions/answeredReads";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { AnsweredFeed } from "./AnsweredFeed";
import { TeamAreaControls } from "./DecisionAreas";
import { LineDecision } from "../line/widgets/LineDecision";
import { useAddressedDecisionView, useDecisionView } from "../../hooks/useDecisionView";
import { useDecisionRows } from "../../hooks/useDecisionRows";
import { useSyncTeamDecisions, useSyncTeamLineDecisions } from "../../hooks/useSyncSessionDecisions";
import { useAnsweredHistory, useAnsweredSearch } from "../../hooks/useAnsweredHistory";
import { isFlowDecision, isTerminalAsk, openDecisionId, terminalAskRow, withView } from "../../lib/decisions/decisionRows";
import { useInboxStore } from "../../store/inboxStore";
import { DECISION_SET_PARAM, decisionQueueHref, decisionScope, decisionSetHref, parseDecisionSet } from "../../lib/decisions/decisionSet";
import type { SessionDecisionItem } from "../../store/inboxStore";
import type { QueueItem } from "../../lib/decisionQueue";
import { modernButton } from "../ui/modernLook";

/** How passing, escalating, areas and the thread work, as people meet them (a published page). */
const GUIDE_URL = "https://codecast.sh/a/uwp726v59XIX";

/** A decision whole, beside the list: a flow's in the flows' reader, any other as its document. */
export function DecisionPeek({ d, onClose }: { d: SessionDecisionItem; onClose: () => void }) {
  return (
    <div className="w-[560px] min-w-0 flex-shrink h-full border-l border-sol-border/40 overflow-y-auto bg-sol-bg" data-decision-peek={d.short_id ?? d._id}>
      <ErrorBoundary name="DecisionPeek" level="panel">
        {isFlowDecision(d) ? <LineDecision id={d._id} quiet inline onClose={onClose} /> : <DecisionDocument id={d.short_id ?? d._id} pager={false} />}
      </ErrorBoundary>
    </div>
  );
}

/** The feeders behind the page: the workspace's decisions and its open flow decisions. Returns the first's result. */
function useDecisionFeeds(workspace: string | null) {
  useSyncTeamLineDecisions(workspace ? [workspace] : []);
  return useSyncTeamDecisions(workspace);
}

export function DecisionsList({ activeId }: { activeId?: string }) {
  const params = useSearchParams();
  const router = useRouter();
  const state = useDecisionView();
  const addressed = useAddressedDecisionView();
  const decisionRows = useDecisionRows();
  const live = useDecisionFeeds(decisionRows.workspaceKey);
  // Mine holds everything the sidebar's Decisions count holds: that count is this same queue, whose sessions parked
  // on a terminal question or permission prompt have no decision row, so they join Mine from it.
  const queue = useDecisionQueue();
  const me = useInboxStore((s) => s.currentUser?._id ?? null);
  const rows = useMemo(() => {
    const terminal = queue.filter((i) => i.source !== "decide").map((i) => terminalAskRow(i, me));
    return terminal.length ? { ...decisionRows, mine: [...decisionRows.mine, ...terminal] } : decisionRows;
  }, [decisionRows, queue, me]);
  const routeOf = (d: SessionDecisionItem) => {
    if (isTerminalAsk(d)) return `/conversation/${d.conversation_id}`;
    return withView(decisionQueueHref(d.short_id ?? d._id), addressed);
  };
  // Mine reads as a list unless the cards are asked for; Answered reads as a feed unless the list is.
  const mode = params?.get("mode");
  const cards = state.view.tab === "mine" && mode === "cards";
  const answeredTab = state.view.tab === "answered";
  const feed = answeredTab && mode !== "list";
  // Answered reaches back past the live rows a page at a time, from the newest answer when the live feed fails, and its
  // search asks the server too.
  const history = useAnsweredHistory(answeredTab ? rows.workspaceKey : null, live.error ? Infinity : live.reach);
  const now = useCoarseNow(60_000);
  const search = useAnsweredSearch(answeredTab ? rows.workspaceKey : null);
  const searching = answeredTab && search.typed.trim().length > 0;
  const serverSearch = useMemo(() => ({
    onChange: search.setQuery,
    alsoMatches: (d: SessionDecisionItem) => search.hits.has(d._id),
    pending: search.pendingFor,
  }), [search.setQuery, search.hits, search.pendingFor]);
  // Unsearched, Answered reads back unbroken in the feed and the list alike: an older card a search brought waits for
  // the walk to reach it.
  const shown = useMemo(() => (answeredTab && !searching
    ? { ...rows, workspace: rows.workspace.filter((d) => answeredInView(d, history.reachedBack, live.reach ?? -Infinity, now)) }
    : rows), [rows, answeredTab, searching, history.reachedBack, live.reach, now]);
  // A search whose answer for the typed words is still on its way is not done, so the feed says it is searching.
  const older = searching
    ? { load: search.more, done: search.done && !search.pendingFor(search.typed), loading: search.loading, failed: search.failed }
    : { load: history.loadOlder, done: history.done, loading: history.loading, failed: history.failed };
  const setMode = useCallback((next: string | null) => {
    const q = new URLSearchParams(params?.toString() ?? "");
    if (next) q.set("mode", next); else q.delete("mode");
    router.replace(`/decisions${q.toString() ? `?${q}` : ""}`);
  }, [params, router]);

  const viewControls: ReactNode = state.view.tab === "mine" ? (
    <div>
      <div className="text-mark uppercase tracking-wider text-sol-text-dim px-1 mb-1">View</div>
      <SegmentedToggle fullWidth value={cards ? "cards" : "list"} onChange={(v) => setMode(v === "cards" ? "cards" : null)}
        items={[{ key: "list", label: "List", icon: LayoutList }, { key: "cards", label: "Cards", icon: Rows3 }]} />
    </div>
  ) : state.view.tab === "answered" ? (
    <div>
      <div className="text-mark uppercase tracking-wider text-sol-text-dim px-1 mb-1">View</div>
      <SegmentedToggle fullWidth value={feed ? "feed" : "list"} onChange={(v) => setMode(v === "list" ? "list" : null)}
        items={[{ key: "feed", label: "Feed", icon: Newspaper }, { key: "list", label: "List", icon: LayoutList }]} />
    </div>
  ) : undefined;

  return (
    <DecisionList
      title="Decisions"
      state={state}
      rows={shown}
      routeOf={routeOf}
      renderPreview={(d, onClose) => (isTerminalAsk(d) ? null : <DecisionPeek d={d} onClose={onClose} />)}
      activeItemId={openDecisionId(rows, activeId)}
      savedViews
      publishOrder={!cards}
      headerExtra={<>
        {state.view.tab === "team" && <TeamAreaControls workspace={rows.workspaceKey} />}
        <a href={GUIDE_URL} target="_blank" rel="noreferrer" aria-label="Decisions guide" data-decisions-guide
          className={`flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-sol-border/40 text-xs text-sol-text-dim hover:text-sol-text hover:border-sol-border transition-colors no-underline ${modernButton({ variant: "outline", size: "sm" })}`}>
          <BookOpen className="w-3 h-3" /><span className="cq-header-collapse">Guide</span>
        </a>
      </>}
      displayExtra={viewControls}
      search={answeredTab ? serverSearch : undefined}
      older={answeredTab ? { hasMore: !older.done, load: older.load, loading: older.loading, failed: older.failed } : undefined}
      customContent={cards ? () => <div className="flex-1 overflow-y-auto"><DecisionQueueList /></div> : feed ? (items) => (
        <AnsweredFeed
          rows={searching ? items.filter((d) => search.hits.has(d._id) || matchesDecisionSearch(d, search.typed)) : items}
          onEnd={older.load} exhausted={older.done} loading={older.loading} failed={older.failed} searching={searching}
        />
      ) : undefined}
    />
  );
}

/** Addresses that name decisions without opening one: `?set=sd-1,sd-2` opens the set at its first. Old stepper addresses still land somewhere useful: `&d=<key>` on its decision's page, `?s=<conversation>` on that
 *  session, and `?mode=step` on the first decision waiting, once the queue has loaded. */
function useOpenNamedDecision(id: string | undefined) {
  const params = useSearchParams();
  const router = useRouter();
  const queue = useDecisionQueue();
  const conv = params?.get("s") ?? null;
  const key = params?.get("d") ?? null;
  const set = id ? [] : parseDecisionSet(params?.get(DECISION_SET_PARAM));
  const legacy = !id && set.length === 0 && (!!conv || params?.get("mode") === "step");
  const pageOf = (i?: QueueItem) => (i?.source === "decide" ? i.shortId ?? i.decisionId ?? null : null);
  const ref = !legacy ? null : key ? pageOf(queue.find((i) => i.key === key)) ?? (key.startsWith("decide:") ? key.slice(7) : null) : conv ? null : pageOf(queue.find((i) => i.source === "decide"));
  // An empty queue may be a cache still loading: wait for it rather than fall back, or the address is lost before the
  // decision it names arrives. A queue that stays empty leaves the list showing under the old address.
  const waiting = !ref && queue.length === 0 && (!!key || !conv);
  const target = set.length > 0 ? decisionSetHref(set[0], set) : !legacy || waiting ? null : ref ? decisionQueueHref(ref) : conv ? `/conversation/${conv}` : "/decisions";
  useWatchEffect(() => {
    if (target) router.replace(target);
  }, [target]);
}

export function DecisionsPage({ id }: { id?: string }) {
  useOpenNamedDecision(id);
  const scope = decisionScope(useSearchParams());
  const addressed = useAddressedDecisionView();
  const list = !id || scope.kind === "queue" ? <DecisionsList activeId={id} /> : scope.kind === "set" ? <DecisionSetList set={scope.set} activeId={id} /> : null;
  return (
    <DetailSplitLayout list={list} closeHref={withView("/decisions", addressed)}>
      {id ? (
        <ErrorBoundary name="Decision" level="panel">
          <DecisionDocument id={id} />
        </ErrorBoundary>
      ) : null}
    </DetailSplitLayout>
  );
}
