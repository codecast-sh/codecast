"use client";
// The Decisions page: one home for every decision. Mine is what the viewer
// owns, escalated and blocking first; Team is every open decision of the
// workspace with its owner, Unassigned a group of its own; Unassigned,
// Escalated and Answered are the same list cut another way. Mine also keeps
// the cards (stacks, scopes, "Waiting in a terminal"). /decisions/<id> opens a
// decision beside the list: the one place a decision is read and answered,
// whether it was opened from here, the inbox or a link. Team carries the
// admins' area controls: Change areas and Share out (DecisionAreas).
import { useCallback, type ReactNode } from "react";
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
import { AnsweredFeed } from "./AnsweredFeed";
import { TeamAreaControls } from "./DecisionAreas";
import { LineDecision } from "../line/widgets/LineDecision";
import { useDecisionView } from "../../hooks/useDecisionView";
import { useDecisionRows } from "../../hooks/useDecisionRows";
import { useSyncTeamDecisions, useSyncTeamLineDecisions } from "../../hooks/useSyncSessionDecisions";
import { isFlowDecision } from "../../lib/decisions/decisionRows";
import { DECISION_SET_PARAM, decisionSetHref, parseDecisionSet, setPosition } from "../../lib/decisions/decisionSet";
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

/** The feeders behind the page: the workspace's decisions and its open flow decisions. A component that draws nothing,
 *  so a push re-renders it alone; the list reads the rows from the store. */
function DecisionFeeds({ workspace }: { workspace: string | null }) {
  useSyncTeamDecisions(workspace);
  useSyncTeamLineDecisions(workspace ? [workspace] : []);
  return null;
}

export function DecisionsList({ activeId }: { activeId?: string }) {
  const params = useSearchParams();
  const router = useRouter();
  const state = useDecisionView();
  const rows = useDecisionRows();
  // A row inside the set the address names opens with that set, so Next keeps walking it; any other row leaves it.
  const named = parseDecisionSet(params?.get(DECISION_SET_PARAM));
  const routeOf = (d: SessionDecisionItem) => {
    const ref = d.short_id ?? d._id;
    return setPosition(named, [d.short_id, d._id]) ? decisionSetHref(ref, named) : `/decisions/${ref}`;
  };
  // Mine reads as a list unless the cards are asked for; Answered reads as a feed unless the list is.
  const mode = params?.get("mode");
  const cards = state.view.tab === "mine" && mode === "cards";
  const feed = state.view.tab === "answered" && mode !== "list";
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

  return (<>
    <DecisionFeeds workspace={rows.workspaceKey} />
    <DecisionList
      title="Decisions"
      state={state}
      rows={rows}
      routeOf={routeOf}
      renderPreview={(d, onClose) => <DecisionPeek d={d} onClose={onClose} />}
      activeItemId={activeId ? rows.mine.find((d) => d.short_id === activeId || d._id === activeId)?._id : undefined}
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
      customContent={cards ? () => <div className="flex-1 overflow-y-auto"><DecisionQueueList /></div> : feed ? (items) => <AnsweredFeed rows={items} /> : undefined}
    />
  </>);
}

/** Old stepper addresses still land somewhere useful: `&d=<key>` on its decision's page, `?s=<conversation>` on that
 *  session, and `?mode=step` on the first decision waiting, once the queue has loaded. Only an old address reads the
 *  queue, so an ordinary page never re-renders when a session or decision changes. */
function LegacyStepRedirect({ id }: { id: string | undefined }) {
  const params = useSearchParams();
  const conv = params?.get("s") ?? null;
  const key = params?.get("d") ?? null;
  const legacy = !id && (!!conv || params?.get("mode") === "step");
  return legacy ? <QueueRedirect conv={conv} decisionKey={key} /> : null;
}

function QueueRedirect({ conv, decisionKey: key }: { conv: string | null; decisionKey: string | null }) {
  const router = useRouter();
  const queue = useDecisionQueue();
  const pageOf = (i?: QueueItem) => (i?.source === "decide" ? i.shortId ?? i.decisionId ?? null : null);
  const ref = key ? pageOf(queue.find((i) => i.key === key)) ?? (key.startsWith("decide:") ? key.slice(7) : null) : conv ? null : pageOf(queue.find((i) => i.source === "decide"));
  // An empty queue may be a cache still loading: wait for it rather than fall back, or the address is lost before the
  // decision it names arrives. A queue that stays empty leaves the list showing under the old address.
  const waiting = !ref && queue.length === 0 && (!!key || !conv);
  const target = waiting ? null : ref ? `/decisions/${ref}` : conv ? `/conversation/${conv}` : "/decisions";
  useWatchEffect(() => {
    if (target) router.replace(target);
  }, [target]);
  return null;
}

export function DecisionsPage({ id }: { id?: string }) {
  return (<>
    <LegacyStepRedirect id={id} />
    <DetailSplitLayout list={<DecisionsList activeId={id} />} closeHref="/decisions">
      {id ? (
        <ErrorBoundary name="Decision" level="panel">
          <DecisionDocument id={id} />
        </ErrorBoundary>
      ) : null}
    </DetailSplitLayout>
  </>);
}
