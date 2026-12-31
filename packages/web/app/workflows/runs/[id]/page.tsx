"use client";

import { flowName } from "@codecast/shared/contracts/flowPool";
import { useMemo, useState } from "react";
import { entityRoute } from "@codecast/shared/entities";
import { attemptWords, useOtherAttempts, useRunAttempt } from "../../../../hooks/useRunAttempt";
import { AttemptMenu } from "../../../../components/ship/AttemptMenu";
import { useT } from "../../../../hooks/useI18n";
import { ShareControl } from "../../../../components/ShareControl";
import { PageHeader } from "../../../../components/ui/page-header";
import { policyTeamOf } from "@codecast/shared/contracts";
import Link from "next/link";
import { useParams } from "next/navigation";
import { RunGate } from "../../../../components/WorkflowContextPanel";
import { RunSessionAsk } from "../../../../components/ship/Journey";
import { ChangeRunHead } from "../../../../components/ship/ChangeRunHead";
import { useRunFlow } from "../../../../hooks/useFlowObject";
import { shipsChange, newerMergedRun } from "../../../../lib/ship/changePage";
import { useJourneyViewer } from "../../../../hooks/useJourneyViewer";
import { WorkflowRunNodes } from "../../../../components/WorkflowRunNodes";
import { formatRunDuration, runNodeCounts, runNodeRows, wfFmtTokens } from "../../../../lib/workflowRun";
import { WorkflowGraphView, type WFNode, type NodeStatus } from "../../../../components/WorkflowGraphView";
import { ChangeCardView, answererNameOf } from "../../../../components/decisions/ChangeCardView";
import { DecisionDiscussion } from "../../../../components/decisions/DecisionDiscussion";
import { CauseRunList, ReportChip, ReportSection, RunOutcomeText, RunPathView, answerTone, useCauseRuns } from "../../../../components/line/RunReport";
import { runPath, cardName, choiceWords, gateRouted, shortDay, type ReportRun, type ReportTask } from "../../../../lib/line/runReport";
import { readsAsPath } from "../../../../lib/line/personalReport";
import { SHIPPED_LINE } from "../../../../lib/line/shippedLine.generated";
import { costParts, costUsd, isLineRun } from "@codecast/shared/contracts/changeCard";
import { useDecisionDetail, useSyncDecisionDetail } from "../../../../hooks/useSyncDecisionDetail";
import { useCoarseNow } from "../../../../hooks/useCoarseNow";
import { lineRefHref, lineWorkspaceHref, type LineSelectionPatch } from "../../../../lib/line/lineWorkspaceUrl";
import { graphKeyOf, type GraphRun } from "../../../../lib/line/lineGraphs";
import { runStatusWords } from "../../../../lib/line/flowFence";
import { useRunWorkflow, useWorkflowRun } from "../../../../hooks/useSyncWorkflows";
import { useInboxStore } from "../../../../store/inboxStore";
import { useForeignWorkspace } from "../../../../hooks/useForeignWorkspace";
import { AuthGuard } from "../../../../components/AuthGuard";
import { AppLoader } from "../../../../components/AppLoader";
import { DashboardLayout } from "../../../../components/DashboardLayout";
import {
  Clock, CheckCircle, XCircle, Loader2, Pause, ExternalLink,
  ChevronLeft, ChevronRight, User, Workflow,
} from "lucide-react";
import { useTitlebarHead } from "../../../../hooks/useTitlebarHead";
import { KeyCap } from "../../../../components/KeyCap";
import { isMac } from "../../../../shortcuts/registry";
import { modernButton, modernField, modernLook } from "../../../../components/ui/modernLook";

interface WorkflowRun {
  _id: string;
  workflow_id?: string;
  workflow_name?: string;
  workflow_label?: string;
  status: "pending" | "running" | "paused" | "completed" | "failed";
  current_node_id?: string;
  node_statuses: any[];
  primary_session_id?: string;
  primary_conversation_id?: string;
  total_tokens?: number;
  goal_override?: string;
  gate_prompt?: string;
  gate_decision_id?: string;
  gate_decision_short_id?: string;
  gate_decision_status?: string;
  gate_choices?: Array<{ key: string; label: string; target: string }>;
  gate_response?: string;
  gate_answer?: string;
  gate_node_id?: string;
  waiting_on_session?: { node_id: string; conversation_id: string; since: number; note: string; blocked?: boolean } | null;
  task_id?: string;
  task_short_id?: string;
  task_title?: string;
  change_short_id?: string | null;
  change_title?: string | null;
  fail_reason?: string;
  merge?: { sha: string; branch: string; into: string; at: number; pr_url?: string };
  card_billed_usd?: number;
  card_list_usd?: number;
  created_at: number;
  updated_at: number;
}

interface Workflow {
  _id: string;
  name: string;
  label?: string;
  slug: string;
  goal?: string;
  nodes: any[];
  edges?: any[];
}

const STATUS_STYLES: Record<string, { icon: React.ComponentType<{ className?: string }>; color: string; bg: string }> = {
  pending:   { icon: Clock,        color: "text-sol-text-dim",   bg: "bg-sol-text-dim/10" },
  running:   { icon: Loader2,      color: "text-sol-cyan",       bg: "bg-sol-cyan/10" },
  paused:    { icon: Pause,        color: "text-sol-yellow",     bg: "bg-sol-yellow/10" },
  completed: { icon: CheckCircle,  color: "text-sol-green",      bg: "bg-sol-green/10" },
  failed:    { icon: XCircle,      color: "text-sol-red",        bg: "bg-sol-red/10" },
};

function RunDetailContent({ runId }: { runId: string }) {
  // Store-fed (hooks/useSyncWorkflows): the run and its workflow paint from
  // the cache; the feeders keep them fresh.
  const run = useWorkflowRun(runId) as WorkflowRun | null | undefined;
  const titlebarRef = useTitlebarHead<HTMLDivElement>();
  const t = useT();
  // One attempt at its change, when the change has a record (docs/architecture/changes.md CH12).
  const attempt = useRunAttempt(run);
  const attempts = useOtherAttempts(run);
  const workflow = useRunWorkflow(run) as Workflow | null | undefined;

  const respondToGate = useInboxStore((s) => s.respondToGate);
  const [gateText, setGateText] = useState("");
  const [graphOpen, setGraphOpen] = useState(false);

  // The report's facts, each from its one home: the cause (the store's task
  // row), the answered gate and its card (the decision's detail feeder), and
  // every run on the same cause.
  const task = useInboxStore((s) => (run?.task_id ? (s.tasks as Record<string, any>)[run.task_id] : undefined)) as (ReportTask & { _id: string; title?: string; project_id?: string | null }) | undefined;
  const decisionRef = run?.gate_decision_short_id ?? run?.gate_decision_id;
  useSyncDecisionDetail(decisionRef);
  const detail = useDecisionDetail(decisionRef);
  const meId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : null));
  const causeRuns = useCauseRuns(run?.task_id);
  // Re-render each minute so the outcome's watch day stays true.
  const nowMs = useCoarseNow(60_000);
  // What the session the run waits on asks a person, so the outcome line and the bar below say the same.
  const ask = useJourneyViewer(run as any).ask ?? null;
  // Who answered the card, named in the path's Decide row.
  const answeredBy = detail?.decision?.status === "answered" ? answererNameOf(detail, meId) : null;
  const phases = useMemo(() => (run ? runPath(run as ReportRun, workflow, task, { answeredBy }) : []), [run, workflow, task, answeredBy]);
  // The project's Line tab, by its short id, named by its workspace when the
  // viewer is in another one (that page asks to switch there).
  const project = useInboxStore((s) => (task?.project_id ? ((s.projects as Record<string, { _id: string; short_id?: string; workspace?: string | null; team_id?: string | null }>)[task.project_id] ?? null) : null));
  const projectForeign = useForeignWorkspace(project);
  // The session that ran it, by its title when this device holds the row.
  const hostTitle = useInboxStore((s) => {
    const id = run?.primary_conversation_id;
    return id ? ((s.conversations as Record<string, { title?: string }>)[id]?.title ?? (s.sessions as Record<string, { title?: string }>)[id]?.title ?? null) : null;
  });
  const projectTitle = useInboxStore((s) => (task?.project_id ? ((s.projects as Record<string, { title?: string }>)[task.project_id]?.title ?? null) : null));
  // The flow the run went through: one that takes a session's change makes this page the change's (ChangeRunHead).
  const { flow: runFlow } = useRunFlow(run as any);

  // Local-first (store respondToGate): the run flips to running on the press.
  const handleGateResponse = (text: string) => {
    if (!text.trim()) return;
    respondToGate(runId, text.trim());
    setGateText("");
  };

  // A run started from a shipped template stores no workflow row (the-line.md
  // L9): only wait for the graph when the run names one.
  if (run === undefined || (run?.workflow_id && workflow === undefined)) {
    return <AppLoader className="min-h-[16rem] h-full" />;
  }

  if (run === null) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-2">
        <p className="text-sol-text-muted text-sm">Run not found</p>
        <Link href="/workflows" className="text-xs text-sol-cyan hover:underline">Back to workflows</Link>
      </div>
    );
  }

  const st = STATUS_STYLES[run.status] || STATUS_STYLES.pending;
  const StatusIcon = st.icon;
  const isActive = run.status === "running" || run.status === "paused";
  const duration = formatRunDuration(run.created_at, isActive ? undefined : run.updated_at);
  const line = isLineRun(run);
  const ended = run.status === "completed" || run.status === "failed";
  // A change run (a whole flow that lands a session's change): its head says where the change stands and links its PR,
  // CI, review, merge and deploys. A segment's run (check, review, ship) keeps the run report.
  const changeFlow = runFlow && shipsChange(runFlow) ? runFlow : null;

  // The answered gate, in words (never a raw key), and its card.
  const decision = detail?.decision;
  const answer = run.gate_answer ? choiceWords(run.gate_answer) : null;
  // The chip's tone follows the edge the answer took, its words only when it took none.
  const routedAnswer = gateRouted(run);
  const card = decision?.card ?? null;
  const prUrl = run.merge?.pr_url ?? card?.diff.pr;
  const taskRef = task?.short_id ?? run.task_short_id;
  const projectId = task?.project_id ?? null;
  // What the run cost, beside how long it took: billed money, and its subscription sessions at list price beside it.
  const cost = card ? costParts(card.cost) : run.card_billed_usd != null ? { billed_usd: run.card_billed_usd, list_usd: run.card_list_usd ?? 0 } : null;
  // The card by what it decided; its key stays behind the link.
  const cardChip = run.gate_decision_short_id ? cardName(answer, card, run.status === "paused") : null;
  // The change's other attempts once it is read; a task may hold several changes, so its runs only stand in.
  const earlier = (attempts ?? causeRuns.filter((r) => r._id !== run._id)) as typeof causeRuns;
  // The newest later one: where a stopped run's change went on.
  const newer = earlier.filter((r) => r.created_at > run.created_at).sort((a, b) => b.created_at - a.created_at)[0]?._id ?? null;

  // The graph behind the toggle: the run's stored workflow, else the shipped
  // line for a line run, with each station's state painted on it.
  const graph = workflow?.nodes?.length ? workflow : line ? SHIPPED_LINE : null;
  const nodeStatuses = Object.fromEntries((run.node_statuses ?? []).map((n: any) => [n.node_id, n.status as NodeStatus]));
  // A line run says its state in the line's word (Shipped, Watching), the
  // same fact as the outcome sentence; another workflow keeps the engine's.
  // One duration: the card's agent minutes when the run has a card (its foot
  // says the same), else the wall time.
  const agentMin = card?.cost.minutes ?? null;
  // Another workflow's run reads as its sessions (WorkflowRunNodes), the
  // same rows a conversation's run chip opens; the line keeps its report.
  const counts = line ? null : runNodeCounts(runNodeRows(run, workflow));
  // The project's line workspace on this run's graph, when the run's project is known.
  const lineHere = projectId ? (patch: LineSelectionPatch) => lineWorkspaceHref(project?.short_id ?? projectId, { graph: graphKeyOf(run as GraphRun), ...patch }) : null;
  const hostHref = run.primary_conversation_id ? `/conversation/${run.primary_conversation_id}` : run.primary_session_id ? `/conversation/${run.primary_session_id}` : null;

  // The run's name, state, facts and share, drawn by whichever header is up.
  // An attempt is named by which one it is, and its change by the link under it.
  const runTitle = attempt ? attemptWords(attempt, t) : run.task_title ?? task?.title ?? flowName({ label: workflow?.label ?? run.workflow_label, name: workflow?.name ?? run.workflow_name });
  // A line run and a personal Ship say their state in their outcome sentence, a change run in its head, never the engine's "Failed".
  const engineChip = (
    changeFlow || readsAsPath(run as ReportRun, workflow as any) ? null : (
      <span className={`flex items-center gap-1 text-xs px-2 py-0.5 rounded-full font-medium ${st.color} ${st.bg}`}>
        <StatusIcon className={`w-3 h-3 ${run.status === "running" ? "animate-spin" : ""}`} />
        {runStatusWords(run.status)}
      </span>
    )
  );
  const statusChip = attempt ? <>{engineChip}<AttemptMenu attempt={attempt} run={run._id} /></> : engineChip;
  const subtitle = (
    <p className={`text-xs text-sol-text-dim mt-0.5 ${attempt ? "flex min-w-0 whitespace-pre [&>*]:shrink-0" : "truncate"}`} data-run-subtitle>
      {/* A long title gives way before the id and the time after it. */}
      {attempt ? <span className="!shrink min-w-0" data-run-change={attempt.change}><Link href={entityRoute("change", attempt.change)!} title={attempt.title} className="flex min-w-0 gap-1.5 text-sol-text-muted hover:text-sol-text">{attempt.title === attempt.change ? null : <span className="truncate">{attempt.title} </span>}<span className="shrink-0 font-mono">{attempt.change}</span></Link></span> : line ? `Flow run${projectTitle ? ` on ${projectTitle}` : ""}` : run.task_title || task?.title ? `Run of ${flowName({ label: workflow?.label ?? run.workflow_label, name: workflow?.name ?? run.workflow_name }, "a workflow")}` : "Workflow run"}
      {run.goal_override && !run.task_title && !attempt ? `: ${run.goal_override}` : ""}
      {counts && counts.sessions > 0 && <span> · {counts.sessions} {counts.sessions === 1 ? "session" : "sessions"}</span>}
      {!line && run.total_tokens ? <span title="Tokens across the run's sessions"> · {wfFmtTokens(run.total_tokens)} tok</span> : null}
      {!card && (agentMin != null && !isActive
        ? <span title="Agent time summed over the run's sessions"> · {agentMin} agent min</span>
        : <span title="Wall time, start to end"> · {duration}</span>)}
      {!card && cost && (cost.billed_usd > 0 || cost.list_usd > 0) && <span title="Money the run billed; its subscription sessions at API list price, an equivalent never billed"> · {costUsd(cost.billed_usd)} billed · {costUsd(cost.list_usd)} at list price</span>}
    </p>
  );
  const share = <ShareControl label="workflow run" path={`/workflows/runs/${run._id}`} publicShare={{ kind: "run", id: run._id, token: (run as any).share_token, team: policyTeamOf("workflow_runs", run) }} />;
  const backHref = attempt ? entityRoute("change", attempt.change)! : line ? (lineHere ? lineHere({ run: run._id, case: run.task_id ?? null }) : "/flows") : "/workflows";
  // Where each fact about the run lives: the session that ran it, its task, its card, its replay.
  const pageChips = (
    <>
      {!line && hostHref && <ReportChip href={hostHref} title="The session that ran this workflow">Ran in {hostTitle ?? "its session"}</ReportChip>}
      {/* A task that only carried this run says nothing the change does not. */}
      {taskRef && !(attempt && (task as { carrier_of?: string } | null)?.carrier_of) && <ReportChip href={`/tasks/${taskRef}`} title={run.task_title ?? task?.title}>{taskRef}{(run.task_title ?? task?.title) ? ` · ${run.task_title ?? task?.title}` : ""}</ReportChip>}
      {/* One chip for the card: it scrolls to the card below, which links its decision. A change run waiting on it says so in its head. */}
      {cardChip && !(changeFlow && run.status === "paused") && (
        <ReportChip href={card && !attempt ? "#run-card" : `/decisions/${run.gate_decision_short_id}`} tone={answer ? answerTone(routedAnswer ? choiceWords(routedAnswer.label) : answer) : "default"} title={card && !attempt ? "The change and its proof, below" : "The decision this run asked"}>
          {cardChip}
        </ReportChip>
      )}
      {/* What changed: the pull request when there is one, else the card's diff below. Its change's page has the code. */}
      {card && !attempt && (prUrl
        ? <ReportChip href={prUrl} external title="The change on GitHub">+{card.diff.added} −{card.diff.removed} in {card.diff.files} {card.diff.files === 1 ? "file" : "files"}</ReportChip>
        : <ReportChip href="#run-card-diff" title="The change's diff, on the card below">+{card.diff.added} −{card.diff.removed} in {card.diff.files} {card.diff.files === 1 ? "file" : "files"}</ReportChip>)}
      {/* This run played step by step, and its problem's whole life, in the project's line workspace (line-workspace.md LW1). */}
      {line && (
        <ReportChip href={lineHere ? lineHere({ view: "replay", run: run._id, case: run.task_id ?? null }) : lineRefHref(run._id)} title={`Play this run through its flow, step by step${projectForeign ? `, read from ${projectForeign.name}` : ""}`}>
          Replay
        </ReportChip>
      )}
      {line && run.task_id && (
        <ReportChip href={lineHere ? lineHere({ view: "problems", case: run.task_id }) : lineRefHref(run.task_id)} title="This problem's life on one time axis: its reports, every attempt to fix it, ships, deploys and what came back">
          Timeline
        </ReportChip>
      )}
    </>
  );

  return (
    <div className="flex flex-col h-full overflow-hidden bg-sol-bg">
      <PageHeader
        legacy={
          <div ref={titlebarRef} className="flex items-center gap-3 px-5 py-3 border-b border-sol-border/20 bg-sol-bg-alt flex-shrink-0">
            <Link href={backHref} className="text-sol-text-dim hover:text-sol-text transition-colors" title={attempt ? t("Back to {id}", { id: attempt.change }) : line ? "Back to flows" : "Back to workflows"}>
              <ChevronLeft className="w-4 h-4" />
            </Link>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                {attempt ? <Workflow className="w-3.5 h-3.5 shrink-0 text-sol-text-dim" aria-hidden /> : null}
                <span className="text-sm font-semibold text-sol-text truncate">
                  {runTitle}
                </span>
                {/* A line run's state is the outcome sentence below; another workflow keeps the engine's word. */}
                {statusChip}
              </div>
              {/* What ran, and how long and what it cost unless the card below says so. */}
              {subtitle}
            </div>
            {share}
          </div>
        }
        title={runTitle}
        icon={attempt ? Workflow : undefined}
        status={statusChip}
        // A flow's run sits under Flows; any other under Workflows (lib/navPlace).
        place={attempt ? [{ label: t("Changes"), href: "/changes" }] : line ? [{ label: "Flows", href: "/flows" }] : undefined}
        backFallback={{ label: attempt ? attempt.change : line ? "Flows" : "Workflows", href: backHref }}
        share={share}
      >
        <div className="min-w-0 text-meta text-sol-text-dim">{subtitle}</div>
      </PageHeader>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-[60rem] mx-auto px-5 py-5 space-y-7">
          {/* What the run did and what is true now, then where each fact lives. */}
          {changeFlow ? <ChangeRunHead run={run} flow={changeFlow} attempt={!!attempt} now_ms={nowMs} chips={pageChips} newer={newer} newerMerged={newerMergedRun(run as any, earlier as any)} /> : (
          <section data-run-report-head>
            <p className="text-[17px] leading-snug font-medium">
              <RunOutcomeText run={run as ReportRun} task={task} graph={workflow as any} ask={ask} />
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {pageChips}
            </div>
          </section>
          )}

          {!changeFlow && isActive && run.waiting_on_session?.blocked ? <RunSessionAsk run={run} now_ms={nowMs} /> : null}

          {!changeFlow && run.status === "paused" && run.gate_decision_id && (
            <RunGate run={run} className="rounded-xl border border-sol-yellow/30 bg-sol-yellow/5 p-3" />
          )}

          {run.status === "paused" && run.gate_prompt && !run.gate_decision_id && (
            <div className="border border-sol-magenta/25 bg-sol-magenta/5 rounded-xl overflow-hidden">
              <div className="px-4 py-2.5 border-b border-sol-magenta/20 flex items-center gap-2">
                <User className="w-3.5 h-3.5 text-sol-magenta" />
                <span className="text-mark text-sol-magenta uppercase tracking-widest font-semibold">Human Gate — awaiting response</span>
              </div>
              <div className="px-4 py-3 space-y-3">
                <p className="text-sm text-sol-text">{run.gate_prompt}</p>
                {run.gate_choices && run.gate_choices.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {run.gate_choices.map(choice => (
                      <button
                        key={choice.key}
                        onClick={() => handleGateResponse(choice.key)}
                        className={`px-3 py-1.5 text-xs font-medium text-sol-text border border-sol-border/30 rounded-lg hover:bg-sol-bg-highlight hover:border-sol-magenta/40 transition-colors disabled:opacity-50 ${modernButton({ variant: "outline", size: "sm" })}`}
                      >
                        <span className="font-mono text-sol-magenta mr-1">[{choice.key}]</span>
                        {choice.label.replace(/^\[.\]\s*/, "")}
                      </button>
                    ))}
                  </div>
                )}
                <div className="flex gap-2 items-end">
                  <textarea
                    value={gateText}
                    onChange={e => setGateText(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleGateResponse(gateText); } }}
                    placeholder="Type your response…"
                    rows={3}
                    className={`flex-1 px-3 py-2 text-sm bg-sol-bg border border-sol-border/40 rounded-lg text-sol-text placeholder-sol-text-dim/50 focus:outline-none focus:border-sol-magenta/50 resize-none disabled:opacity-50 ${modernLook(modernField, "modern:text-body")}`}
                  />
                  <button
                    onClick={() => handleGateResponse(gateText)}
                    disabled={!gateText.trim()}
                    className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-sol-magenta border border-sol-magenta/30 rounded-lg hover:bg-sol-magenta/10 transition-colors disabled:opacity-40 whitespace-nowrap ${modernButton({ variant: "soft", tone: "magenta", size: "md" })}`}
                  >
                    Send
                    <span className="inline-flex gap-0.5 opacity-80">
                      <KeyCap size="xs">{isMac ? "⌘" : "Ctrl"}</KeyCap>
                      <KeyCap size="xs">↵</KeyCap>
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {readsAsPath(run as ReportRun, workflow as any) ? (
            <ReportSection title={line ? "The path" : "Steps"}>
              <RunPathView phases={phases} ended={ended} />
            </ReportSection>
          ) : (
            <WorkflowRunNodes run={run} workflow={workflow} headings="page" reachedOnly={!!changeFlow} className="-mx-2 space-y-7" />
          )}

          {/* An attempt's card is on its change's page, and its chip above opens the decision. */}
          {card && !attempt && (
            <ReportSection
              title="The card"
              id="run-card"
              aside={run.gate_decision_short_id ? <Link href={`/decisions/${run.gate_decision_short_id}`} className="hover:text-sol-blue hover:underline" title={run.gate_decision_short_id} data-run-card-decision>Open the decision</Link> : undefined}
            >
              {/* Who answered is the path's Decide row and what shipped is the
                  outcome above, so an answered card carries no footer. */}
              <ChangeCardView card={card} density="inline" recommend={decision?.status !== "answered"} diffAnchor="run-card-diff" />
              {run.gate_decision_id && <div className="mt-4"><DecisionDiscussion decisionId={run.gate_decision_id} /></div>}
            </ReportSection>
          )}

          {earlier.length > 0 && !attempt && (
            <ReportSection title={`${earlier.some((r) => r.created_at > run.created_at) ? "Other" : "Earlier"} runs on ${taskRef ?? "this problem"}`}>
              <CauseRunList runs={earlier} current={run._id} newest={Math.max(run.created_at, ...earlier.map((r) => r.created_at))} graphOf={(r) => (r.workflow_id && r.workflow_id === run.workflow_id ? (workflow as any) : null)} />
            </ReportSection>
          )}

          {(line || graph) && <section data-run-graph>
            <button type="button" onClick={() => setGraphOpen((o) => !o)} className="inline-flex items-center gap-1 text-mark font-semibold uppercase tracking-wider text-sol-text-dim hover:text-sol-text-muted" aria-expanded={graphOpen} data-run-graph-toggle>
              <ChevronRight className={`w-3 h-3 transition-transform ${graphOpen ? "rotate-90" : ""}`} />
              {graphOpen ? "Hide the graph" : "Show the graph"}
            </button>
            {graphOpen && (
              <div className="mt-2 space-y-2">
                {graph && (
                  <div className="rounded-xl overflow-hidden border border-sol-border/30" style={{ height: 300 }}>
                    <WorkflowGraphView nodes={graph.nodes as WFNode[]} edges={(graph.edges ?? []) as any} nodeStatuses={nodeStatuses} currentNodeId={isActive ? run.current_node_id : undefined} fitPadding={0.08} fitLayers={6} fitAround={isActive ? run.current_node_id : undefined} minimap={false} />
                  </div>
                )}
                {line && (
                  <div className="border border-sol-border/20 bg-sol-bg-alt rounded-xl overflow-hidden">
                    <WorkflowRunNodes run={run} workflow={workflow} className="p-2 space-y-2" />
                  </div>
                )}
              </div>
            )}
          </section>}

          <div className="flex items-center justify-between text-meta text-sol-text-dim pb-2">
            <span title={new Date(run.created_at).toLocaleString()}>started {shortDay(run.created_at)}, {new Date(run.created_at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}</span>
            {line && run.primary_session_id && (
              <Link href={`/conversation/${run.primary_session_id}`} className="flex items-center gap-1 hover:text-sol-cyan transition-colors">
                <ExternalLink className="w-3 h-3" />
                primary session
              </Link>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function WorkflowRunPage() {
  const params = useParams<{ id: string }>();
  const id = params.id!;
  return (
    <AuthGuard>
      <DashboardLayout>
        <RunDetailContent runId={id} />
      </DashboardLayout>
    </AuthGuard>
  );
}
