"use client";

import { CardUntilFact } from "./CardUntil";
import { useMemo } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronRight } from "lucide-react";
import { getProjectName, type InboxSession, type SessionDecisionItem } from "../../store/inboxStore";
import { useInboxStore } from "../../store/inboxStore";
import { useCollectionRows } from "../../hooks/useCollectionRows";
import { useDecisionQueue } from "../../hooks/useDecisionQueue";
import { useT } from "../../hooks/useI18n";
import { SectionHeader } from "../inbox/SectionHeader";
import { askedOfViewer, askingOutsideQueue, decisionGroupKey, isStackedAsk, numberedQueue, type QueueItem } from "../../lib/decisionQueue";
import { WorkspaceTile } from "../identity/WorkspaceTile";
import { ACTIVE_CARD_CLASS } from "../inbox/sessionCardTypes";
import { ModernFlowChip, ModernProjectChip } from "../inbox/ModernCardParts";
import { workProjectSig } from "../../lib/workProjectSig";
import { useSyncWorkflowRun } from "../../hooks/useSyncWorkflows";
import { gateRunLabel } from "../../lib/decisionLinks";
import { decisionQueueHref } from "../../lib/decisions/decisionSet";
import { PriorityRankChip } from "../inbox/PriorityRankChip";
import { rankLabelOf, type PriorityRankLabel, type PriorityStanding } from "../../store/priorityOrder";
import { projectRootOf } from "../../lib/recentProjectPaths";
import { compactAge } from "../../lib/threadState";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { priorityCardAsk } from "../../lib/priorityCardDecision";
import { useJumpToDecisionAsk } from "../../hooks/useJumpToDecisionAsk";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useMountEffect } from "../../hooks/useMountEffect";

// The inbox panel's Decisions section IS the decision queue: one row per
// decision waiting on the viewer, grouped under the session that asked. Its
// count and the sidebar's are the same number (useDecisionQueue().length).
// A row opens the decision's page (/decisions/<id>), the one place a decision
// is read and answered, and the row whose page is open is lit. A terminal
// question or permission prompt has no page; its row opens the session.
// Advisory asks (the agent already went ahead on a default) are not in the
// queue; they fold into one row. Each asking session leads with the rank and
// title of the viewer's priority it serves; in the inbox's Priorities view
// the queue itself is in rank order (useDecisionQueue, store/priorityOrder
// sortQueueByPriority), so the rows' numbers and the order they show agree.

const advisoryWhere = (d: SessionDecisionItem) => d.status === "pending" && !d.trial && !isStackedAsk(d);
// A priority card is its person's, not its session's question: it lists on
// its own row in its short form, under no session.
const cardWhere = (d: SessionDecisionItem) => d.status === "pending" && !!d.priority_card;
const cardSig = (d: SessionDecisionItem) => `${d.status}:${d.priority_card?.changes.length ?? 0}`;
const advisorySig = (d: SessionDecisionItem) => `${d.status}:${d.blocking ? 1 : 0}:${d.stack_id ?? ""}:${d.in_queue === false ? 0 : 1}:${(d.asked_user_ids ?? []).join(",")}`;

// How many decisions the section draws before folding the rest into one row:
// it leads the inbox, so it must leave the sections under it on screen.
const SHOWN_ASKS = 8;

type Group = { key: string; conversationId: string; title: string; card?: string; where?: Where; flow?: { runId: string; name?: string }; asks: { item: QueueItem; n: number }[]; session?: InboxSession };

// Where the session runs: the folder (a managed worktree folds to the
// repository it hangs off) and the repository's name, as the rail names it.
type Where = { project: string; directory: string };
const whereOf = (session?: InboxSession, recorded?: string): Where | undefined => {
  const path = session?.git_root || session?.project_path || recorded;
  if (!path) return undefined;
  const directory = projectRootOf(path);
  return { project: getProjectName(directory), directory };
};

// The flow that asked: the session's own flow when it works for one, else
// the run a station's decision names.
const flowOf = (session: InboxSession | undefined, runId: string | undefined) =>
  session?.flow_run_id ? { runId: session.flow_run_id, name: session.flow_name ?? undefined } : runId ? { runId } : undefined;

// The decision's page, for an authored decision; a terminal prompt has none.
const decisionRef = (item: QueueItem) => (item.source === "decide" ? item.shortId ?? item.decisionId ?? null : null);
const openRef = (pathname: string | null) => pathname?.match(/^\/decisions\/([^/?#]+)/)?.[1]?.toLowerCase() ?? null;

export function InboxDecisionQueue({
  collapsed,
  onToggle,
  activeSessionId,
  extraSessions,
  onSelectSession,
  matches,
  priorityPlaceOf,
  arrange,
}: {
  collapsed: boolean;
  onToggle: () => void;
  activeSessionId?: string | null;
  /** Sessions the inbox files as asking that hold nothing in the viewer's queue. */
  extraSessions: InboxSession[];
  onSelectSession: (session: InboxSession, e?: React.MouseEvent) => void;
  /** The inbox's chip filter, by the asking session: under a chip the section
   *  lists only the decisions of sessions that pass it. Each keeps its place
   *  number in the whole queue. */
  matches?: (conversationId: string) => boolean;
  /** Where a session stands in the viewer's priority order: its chip. */
  priorityPlaceOf?: (s: InboxSession) => PriorityStanding;
  /** Grouped by Status: the asking sessions outside the queue follow the chosen sort, as the queue does. */
  arrange?: (rows: InboxSession[]) => InboxSession[];
}) {
  const t = useT();
  const fullQueue = useDecisionQueue();
  // A queue item carries the session row it was built from; a priority link
  // is read off the store's current row, which the panel's reader is keyed on.
  const placeOfConv = (id: string, row?: InboxSession) => {
    const live = (useInboxStore.getState().sessions as Record<string, InboxSession | undefined>)[id] ?? row;
    return live && priorityPlaceOf ? priorityPlaceOf(live) : null;
  };
  const numbered = useMemo(() => numberedQueue(fullQueue, matches), [fullQueue, matches]);
  const queue = useMemo(() => numbered.map(({ item }) => item), [numbered]);
  // The decision whose page is open, by the address: its row is lit.
  const open = openRef(usePathname());
  const cursor = open ? queue.find((i) => [i.shortId, i.decisionId].some((r) => r?.toLowerCase() === open))?.key ?? null : null;
  const now = useCoarseNow(60_000);
  const meId = useInboxStore((s) => s.currentUser?._id as string | undefined);
  const showAgent = useInboxStore((s) => s.clientState.ui?.show_agent_icon !== false);
  const advisoryRows = useCollectionRows<SessionDecisionItem>("sessionDecisions", { where: advisoryWhere, sig: advisorySig });
  const cardRows = useCollectionRows<SessionDecisionItem>("sessionDecisions", { where: cardWhere, sig: cardSig });
  const cardAsk = useMemo(() => new Map(cardRows.map((d) => [d._id, priorityCardAsk(d.priority_card!)])), [cardRows]);
  const advisory = useMemo(() => advisoryRows.filter((d) => askedOfViewer(d, meId) && (!matches || matches(d.conversation_id))).length, [advisoryRows, meId, matches]);

  const groups = useMemo(() => {
    const byConv = new Map<string, Group>();
    numbered.forEach(({ item, n }) => {
      const card = item.decisionId ? cardAsk.get(item.decisionId) : undefined;
      const key = decisionGroupKey(item, !!card);
      let g = byConv.get(key);
      if (!g) {
        g = {
          key,
          card,
          conversationId: item.conversationId,
          title: item.session?.title || item.sessionTitle || "Session",
          where: whereOf(item.session, item.projectPath),
          flow: flowOf(item.session, item.runId),
          asks: [],
          session: item.session,
        };
        byConv.set(key, g);
      }
      g.asks.push({ item, n });
    });
    return [...byConv.values()];
  }, [numbered, cardAsk]);
  // The first groups up to SHOWN_ASKS decisions, plus the lit one wherever it sits.
  const isLit = (g: Group) => (cursor || g.card ? g.asks.some((a) => a.item.key === cursor) : g.conversationId === activeSessionId);
  const shown: Group[] = [];
  let budget = SHOWN_ASKS;
  for (const g of groups) {
    if (budget > 0 || isLit(g)) shown.push(g);
    if (budget > 0) budget -= g.asks.length;
  }
  const hidden = queue.length - shown.reduce((n, g) => n + g.asks.length, 0);
  const asking = useMemo(() => askingOutsideQueue(queue, extraSessions), [queue, extraSessions]);
  const extras = arrange ? arrange(asking) : asking;
  // Ctrl+J/K walks the sessions in the order drawn here (store/panelNavSets orderDrawnQuestions).
  const drawnSig = [...shown.filter((g) => !g.card).map((g) => g.conversationId), ...extras.map((x) => x._id)].join(",");
  useWatchEffect(() => useInboxStore.getState().setDecisionNavOrder(drawnSig ? drawnSig.split(",") : []), [drawnSig]);
  useMountEffect(() => () => useInboxStore.getState().setDecisionNavOrder(null));
  const rankOf = (id: string, row?: InboxSession) => (priorityPlaceOf ? rankLabelOf(placeOfConv(id, row)) : undefined);
  // Collapsed, the section still draws the open session's card under its
  // header (the rail's peek, GlobalSessionPanel's renderSection), and nothing else.
  const peekGroups = collapsed ? shown.filter(isLit) : shown;
  const peekExtras = collapsed ? extras.filter((x) => x._id === activeSessionId) : extras;
  const peeking = collapsed && (peekGroups.length > 0 || peekExtras.length > 0);

  if (queue.length === 0 && extras.length === 0 && advisory === 0) return null;
  return (
    <div>
    <SectionHeader label={t("Decisions")} count={queue.length} color="text-sol-violet" sectionKey="questions" collapsed={collapsed} onToggle={onToggle} />
    {(!collapsed || peeking) && <div className={peeking ? "relative inbox-peek" : "pb-2 pt-1"} data-inbox-decision-queue>
      {peekGroups.map((g) => {
        const lit = isLit(g);
        if (g.card) {
          const { item, n } = g.asks[0];
          return (
            <div key={g.key} data-mc="card" data-active={lit ? "true" : undefined} data-decision-queue-priority-card
              className={`relative overflow-hidden py-2 pl-3 pr-3 transition-colors ${lit ? ACTIVE_CARD_CLASS : "hover:bg-sol-bg-alt/80"}`}>
              <Link
                href={decisionRef(item) ? decisionQueueHref(decisionRef(item)!) : "/decisions"}
                data-decision-queue-row={n}
                data-here={lit ? "true" : undefined}
                className={`flex items-baseline gap-2 min-w-0 py-0.5 text-ui no-underline ${lit ? "text-sol-text font-medium" : "text-sol-text-muted hover:text-sol-text"}`}
              >
                <span className={`w-5 shrink-0 text-center tabular-nums font-mono text-mark ${lit ? "text-sol-cyan" : "text-sol-text-dim"}`}>{n}</span>
                <span className="truncate">{g.card}</span>
                <CardUntilFact decision={item} now={now} /><span className="ml-auto shrink-0 pl-1 tabular-nums text-meta text-sol-text-dim" title={`Asked ${new Date(item.createdAt).toLocaleString()}`} data-decision-queue-age>{compactAge(now - item.createdAt)}</span>
              </Link>
            </div>
          );
        }
        // The session's name opens its conversation at the ask; each question opens its decision's page.
        const firstAsk = g.asks.find(({ item }) => item.source === "decide")?.item;
        return (
          <QueueCard
            key={g.key}
            id={g.conversationId}
            lit={lit}
            row={g.session}
            title={g.title}
            where={g.where}
            flow={g.flow}
            ask={firstAsk ? { decisionId: firstAsk.decisionId, question: firstAsk.question } : undefined}
            onSelect={g.session ? (e) => onSelectSession(g.session!, e) : undefined}
            showAgent={showAgent}
            rank={rankOf(g.conversationId, g.session)}
          >
            {g.asks.map(({ item, n }) => {
              const here = cursor ? item.key === cursor : lit && n === g.asks[0].n;
              const ref = decisionRef(item);
              const rowClass = `flex w-full items-baseline gap-2 min-w-0 py-0.5 text-left text-ui no-underline ${here ? "text-sol-text font-medium" : "text-sol-text-muted hover:text-sol-text"}`;
              const content = (
                <>
                  <span className={`w-5 shrink-0 text-center tabular-nums font-mono text-mark ${here ? "text-sol-cyan" : "text-sol-text-dim"}`}>{n}</span>
                  <span className="truncate">{item.source === "permission" ? `Permission: ${item.question}` : item.question}</span>
                  {item.heldByRole && <span className="shrink-0 text-meta text-sol-text-dim">lead</span>}
                  <CardUntilFact decision={item} now={now} /><span className="ml-auto shrink-0 pl-1 tabular-nums text-meta text-sol-text-dim" title={`Asked ${new Date(item.createdAt).toLocaleString()}`} data-decision-queue-age>{compactAge(now - item.createdAt)}</span>
                </>
              );
              const data = { "data-decision-queue-row": n, "data-here": here ? "true" : undefined };
              return ref || !item.session
                ? <Link key={item.key} href={ref ? decisionQueueHref(ref) : "/decisions"} {...data} className={rowClass}>{content}</Link>
                : <button key={item.key} type="button" onClick={(e) => onSelectSession(item.session!, e)} {...data} className={rowClass}>{content}</button>;
            })}
          </QueueCard>
        );
      })}
      {hidden > 0 && !collapsed && (
        <Link
          href="/decisions"
          data-decision-queue-more={hidden}
          className="mx-1.5 flex items-center justify-between rounded-lg px-3 py-1.5 text-[12px] text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-alt no-underline"
        >
          <span>{hidden} more</span>
          <ChevronRight className="w-3 h-3" />
        </Link>
      )}
      {peekExtras.map((session) => (
        <QueueCard
          key={session._id}
          id={session._id}
          lit={session._id === activeSessionId}
          row={session}
          title={session.title || "Session"}
          where={whereOf(session)}
          flow={flowOf(session, undefined)}
          onSelect={(e) => onSelectSession(session, e)}
          showAgent={showAgent}
          rank={rankOf(session._id, session)}
        />
      ))}
      {advisory > 0 && !collapsed && (
        <Link
          href="/decisions?tab=mine&blocking=advisory"
          data-decision-advisory={advisory}
          className="mx-1.5 mt-1 flex items-center justify-between rounded-lg border border-dashed border-sol-border/60 px-2.5 py-1.5 text-[12px] text-sol-text-dim hover:text-sol-text no-underline"
        >
          <span>Agents went ahead without you</span>
          <span className="flex items-center gap-0.5 font-mono text-mark tabular-nums">{advisory}<ChevronRight className="w-3 h-3" /></span>
        </Link>
      )}
    </div>}
    </div>
  );
}

// One asking session, drawn the way the rail draws a session card: the same
// frame and ground (data-session-id under the rail, data-mc for Modern), the
// workspace tile leading the title, and the open card's treatment when it is
// the session on screen or holds the decision whose page is open.
function QueueCard({ id, lit, row, title, where, flow, ask, onSelect, showAgent, rank, children }: {
  id: string;
  lit: boolean;
  row?: InboxSession;
  title: string;
  where?: Where;
  flow?: { runId: string; name?: string };
  /** The card's first authored ask: the session's name opens the conversation
   *  scrolled to it, with the decision folded so the thread shows. */
  ask?: { decisionId?: string; question: string };
  onSelect?: (e: React.MouseEvent) => void;
  showAgent: boolean;
  /** The card's priority label (PriorityRankChip). */
  rank?: PriorityRankLabel;
  children?: React.ReactNode;
}) {
  // The session card's own chips: the project it works in (its work project,
  // else its repository), then the flow that asked.
  const workProject = useInboxStore((s) => workProjectSig(s as any, id));
  const jumpToAsk = useJumpToDecisionAsk(ask ? id : undefined, ask?.decisionId, ask?.question ?? "");
  const head = (
    <>
      <span className="flex h-5 w-5 shrink-0 items-center justify-center"><WorkspaceTile row={row ?? {}} size={20} showAgent={showAgent} /></span>
      <span className="min-w-0 flex-1 truncate text-body font-medium text-sol-text">{title}</span>
    </>
  );
  // Under the asks, as the session card's third line: the title keeps the whole first line.
  const chips = (rank || where || workProject || flow) && (
    <div data-mc-line3 data-decision-queue-chips className="mt-1.5 flex min-w-0 items-center gap-1 overflow-hidden pl-7">
      {rank && <PriorityRankChip rank={rank} sessionId={id} />}
      {(where || workProject) && <ModernProjectChip project={where?.project ?? "unknown"} label={null} directory={where?.directory} workProject={workProject || undefined} className="shrink-[1000] min-w-[3rem]" />}
      {flow && <QueueFlowChip runId={flow.runId} name={flow.name} />}
    </div>
  );
  const headClass = "flex min-w-0 flex-1 items-center gap-2 text-left no-underline";
  return (
    <div
      data-session-id={id}
      data-active={lit ? "true" : undefined}
      data-mc="card"
      className={`relative overflow-hidden py-2 pl-3 pr-3 transition-colors ${lit ? ACTIVE_CARD_CLASS : "hover:bg-sol-bg-alt/80"}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={(e) => { if (ask && !(e.metaKey || e.ctrlKey || e.shiftKey) || !onSelect) void jumpToAsk(); else onSelect(e); }}
          className={headClass}
          title={`Open the conversation: ${title}`}
          data-decision-queue-session={id}
        >{head}</button>
        {/* The compact list hides the chip line, so the rank sits here, as on a
            session card. Beside the head, not in it: the chip is a link of its own. */}
        {rank && <span data-mc-compact-rank className="hidden"><PriorityRankChip rank={rank} sessionId={id} /></span>}
      </div>
      {children && <div className="mt-1">{children}</div>}
      {chips}
    </div>
  );
}

// A station's decision names its run, not its flow: the run row (fed per
// card, as the gate chip on a decision card is) says which flow it is.
function QueueFlowChip({ runId, name }: { runId: string; name?: string }) {
  useSyncWorkflowRun(name ? undefined : runId);
  const fromRun = useInboxStore((s) => {
    const run = name ? undefined : (s as any).workflowRuns?.[runId];
    return run ? gateRunLabel(run).workflow : undefined;
  });
  return <ModernFlowChip runId={runId} name={name ?? fromRun} className="shrink-0" />;
}
