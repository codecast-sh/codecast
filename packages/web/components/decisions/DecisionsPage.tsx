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
import { BookOpen, LayoutList, Rows3 } from "lucide-react";
import { DetailSplitLayout } from "../DetailSplitLayout";
import { ErrorBoundary } from "../ErrorBoundary";
import { SegmentedToggle } from "../SegmentedToggle";
import { useDecisionQueue } from "../../hooks/useDecisionQueue";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { DecisionQueueList } from "./DecisionQueueList";
import { DecisionDocument } from "./DecisionDocument";
import { DecisionList } from "./DecisionList";
import { TeamAreaControls } from "./DecisionAreas";
import { LineDecision } from "../line/widgets/LineDecision";
import { useDecisionView } from "../../hooks/useDecisionView";
import { useDecisionRows } from "../../hooks/useDecisionRows";
import { useSyncTeamDecisions, useSyncTeamLineDecisions } from "../../hooks/useSyncSessionDecisions";
import { isFlowDecision } from "../../lib/decisions/decisionRows";
import type { SessionDecisionItem } from "../../store/inboxStore";
import { modernButton } from "../ui/modernLook";

const routeOf = (d: SessionDecisionItem) => `/decisions/${d.short_id ?? d._id}`;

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

/** The feeders behind the page: the workspace's decisions and its open flow decisions. */
function useDecisionFeeds(workspace: string | null) {
  useSyncTeamDecisions(workspace);
  useSyncTeamLineDecisions(workspace ? [workspace] : []);
}

export function DecisionsList({ activeId }: { activeId?: string }) {
  const params = useSearchParams();
  const router = useRouter();
  const state = useDecisionView();
  const rows = useDecisionRows();
  useDecisionFeeds(rows.workspaceKey);
  const cards = state.view.tab === "mine" && params?.get("mode") === "cards";
  const setCards = useCallback((on: boolean) => {
    const q = new URLSearchParams(params?.toString() ?? "");
    if (on) q.set("mode", "cards"); else q.delete("mode");
    router.replace(`/decisions${q.toString() ? `?${q}` : ""}`);
  }, [params, router]);

  const mineControls: ReactNode = state.view.tab === "mine" ? (
    <div>
      <div className="text-mark uppercase tracking-wider text-sol-text-dim px-1 mb-1">View</div>
      <SegmentedToggle fullWidth value={cards ? "cards" : "list"} onChange={(v) => setCards(v === "cards")}
        items={[{ key: "list", label: "List", icon: LayoutList }, { key: "cards", label: "Cards", icon: Rows3 }]} />
    </div>
  ) : undefined;

  return (
    <DecisionList
      title="Decisions"
      state={state}
      rows={rows}
      routeOf={routeOf}
      renderPreview={(d, onClose) => <DecisionPeek d={d} onClose={onClose} />}
      activeItemId={activeId ? rows.mine.find((d) => d.short_id === activeId || d._id === activeId)?._id : undefined}
      savedViews
      publishOrder
      headerExtra={<>
        {state.view.tab === "team" && <TeamAreaControls workspace={rows.workspaceKey} />}
        <a href={GUIDE_URL} target="_blank" rel="noreferrer" aria-label="Decisions guide" data-decisions-guide
          className={`flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-sol-border/40 text-xs text-sol-text-dim hover:text-sol-text hover:border-sol-border transition-colors no-underline ${modernButton({ variant: "outline", size: "sm" })}`}>
          <BookOpen className="w-3 h-3" /><span className="cq-header-collapse">Guide</span>
        </a>
      </>}
      displayExtra={mineControls}
      customContent={cards ? () => <div className="flex-1 overflow-y-auto"><DecisionQueueList /></div> : undefined}
    />
  );
}

/** The retired stepper's addresses (`?s=<conversation>&d=<key>`, `?mode=step`) open the
 *  decision they named on its page, or the asking session for a terminal prompt. */
function useLegacyStepRedirect(id: string | undefined) {
  const params = useSearchParams();
  const router = useRouter();
  const queue = useDecisionQueue();
  const conv = params?.get("s") ?? null;
  const key = params?.get("d") ?? null;
  const legacy = !id && (!!conv || params?.get("mode") === "step");
  const item = legacy ? queue.find((i) => i.key === key) ?? queue.find((i) => (conv ? i.conversationId === conv : true) && i.source === "decide") : undefined;
  const ref = item?.source === "decide" ? item.shortId ?? item.decisionId : key?.startsWith("decide:") ? key.slice(7) : null;
  const target = !legacy ? null : ref ? `/decisions/${ref}` : conv ? `/conversation/${conv}` : "/decisions";
  useWatchEffect(() => {
    if (target) router.replace(target);
  }, [target]);
}

export function DecisionsPage({ id }: { id?: string }) {
  useLegacyStepRedirect(id);
  return (
    <DetailSplitLayout list={<DecisionsList activeId={id} />} closeHref="/decisions">
      {id ? (
        <ErrorBoundary name="Decision" level="panel">
          <DecisionDocument id={id} />
        </ErrorBoundary>
      ) : null}
    </DetailSplitLayout>
  );
}
