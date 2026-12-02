import { RepositoryLinks } from "./repo/RepositoryLinks";
import { Button } from "./ui/button";
import { ShortId } from "./ShortId";
import { PLAN_STATUS_CONFIG } from "../lib/planStatus";
import { memo, useState, useCallback, useMemo } from "react";
import Link from "next/link";
import { AvatarImg } from "../lib/avatarCache";
import { useMutation } from "convex/react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import { closeTaskWithGuard, createTaskAndAdopt } from "../lib/taskActions";
import { mergeLiveTasks, computePlanProgress, findEntityInStore, lookup } from "../lib/liveEntities";
import { Badge } from "./ui/badge";
import { AppLoader } from "./AppLoader";
import { usePlanDetail } from "../hooks/useSyncPlans";
import { TaskStatusBadge, getExecStatusConfig } from "./TaskStatusBadge";
import { LivenessDot, ActiveSessionBadge } from "./LivenessDot";
import { WorkflowContextPanel } from "./WorkflowContextPanel";
import { EntryTimeline } from "./EntryTimeline";
import { ExternalEventRow } from "./feed/ExternalEventRow";
import { externalEventRowToExternalEvent, type ExternalEventRecord } from "../lib/externalEvents";
import { useSyncPlanExternalEvents, useExternalEvents, externalEventsNewestFirst } from "../hooks/useSyncExternalEvents";
import { toast } from "sonner";
import {
  Circle,
  CircleDot,
  CheckCircle2,
  PauseCircle,
  XCircle,
  MessageSquare,
  GitBranch,
  ExternalLink,
  FileText,
  ChevronDown,
  ChevronRight,
  Plus,
  Zap,
  Timer,
  Activity,
  Layers,
  Search,
  RotateCw,
  Play,
} from "lucide-react";
import { taskPriority, taskPriorityLevel } from "../lib/taskPriority";
import { Mark } from "./Mark";
import { taskStatusMarkId } from "../lib/marks/work";
import Markdown from "react-markdown";
import { entityRemarkPlugins } from "../lib/remarkEntityIds";
import { EntityAwareCode, EntityAwareLink } from "./EntityIdPill";
import { clipFade } from "./CollapsibleBody";
import { PlanBoardView } from "./PlanBoardView";
import { PlanGraphView } from "./PlanGraphView";
import { PlanOriginSession } from "./PlanOriginSession";
import { TaskBlockedMark } from "./tasks/TaskBlockedMark";
import { LivePulseDot } from "./SessionActivityLine";
import { PlanPanelBar, PlanPanelTitleRow } from "./PlanPanelHead";
import { useIsModernStyle } from "../hooks/useVisualStyle";
import { usePlanActiveSessions, usePlanStoreTasks, useStableRows } from "./work/planWakeRows";
import { useTaskHref } from "../lib/taskHrefContext";
import { SwitchReview } from "./consequential/ConsequentialSwitch";
import { useRunCost } from "./consequential/useRunCost";
import { workflowAgentSteps, workflowRunLedger, workflowSteps } from "./work/startLedgers";
import { useWorkflow } from "../hooks/useSyncWorkflows";
import { teamMembersOf } from "../lib/activeTeam";

const api = _api as any;

export { PLAN_STATUS_CONFIG };

const STATUS_CONFIG = PLAN_STATUS_CONFIG;

const TASK_STATUS_CONFIG: Record<string, { icon: typeof Circle; color: string; label: string }> = {
  open: { icon: Circle, color: "text-sol-blue", label: "Open" },
  in_progress: { icon: CircleDot, color: "text-sol-yellow", label: "In Progress" },
  in_review: { icon: CircleDot, color: "text-sol-violet", label: "Review" },
  done: { icon: CheckCircle2, color: "text-sol-green", label: "Done" },
  dropped: { icon: XCircle, color: "text-sol-text-dim", label: "Dropped" },
  draft: { icon: Circle, color: "text-sol-text-dim", label: "Draft" },
};


const TASK_STATUS_CYCLE = ["open", "in_progress", "done"];

const PRIORITY_CYCLE = ["low", "medium", "high", "urgent"];

const ALL_TASK_STATUSES = ["open", "in_progress", "in_review", "done", "dropped", "backlog"];

function formatTimestamp(ts: number): string {
  return new Date(ts).toLocaleString("en-US", {
    month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function getRelativeTime(timestamp: number): string {
  const diffMs = Date.now() - timestamp;
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatDuration(startMs: number, endMs: number): string {
  const mins = Math.floor((endMs - startMs) / 60000);
  if (mins < 1) return "<1m";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hours}h ${rem}m` : `${hours}h`;
}

const OUTCOME_STYLES: Record<string, { border: string; label: string; badge: string }> = {
  shipped: { border: "border-l-sol-green/60", label: "shipped", badge: "bg-sol-green/10 text-sol-green/70" },
  progress: { border: "border-l-sol-yellow/40", label: "progress", badge: "bg-sol-yellow/8 text-sol-yellow/60" },
  blocked: { border: "border-l-sol-red/50", label: "blocked", badge: "bg-sol-red/12 text-sol-red/70" },
  unknown: { border: "border-l-sol-text-dim/15", label: "", badge: "" },
};

export function PlanProgressBar({ progress }: { progress: { total: number; done: number; in_progress: number; open: number } }) {
  const { total, done, in_progress, open } = progress;
  const donePct = (done / total) * 100;
  const ipPct = (in_progress / total) * 100;
  const pctComplete = Math.round(donePct);
  const isComplete = done === total;

  return (
    <div className="mb-6 px-4 py-3.5 bg-sol-bg-alt/40 rounded-xl border border-sol-border/25">
      <div className="flex items-center justify-between mb-2.5">
        <div className="flex items-center gap-2">
          {isComplete ? (
            <Mark id="task.done" labeled><CheckCircle2 className="w-3.5 h-3.5 text-sol-green" /></Mark>
          ) : in_progress > 0 ? (
            <Mark id="task.in_progress" labeled><CircleDot className="w-3.5 h-3.5 text-sol-yellow animate-pulse" /></Mark>
          ) : (
            <Mark id="task.open" labeled><Circle className="w-3.5 h-3.5 text-sol-text-dim" /></Mark>
          )}
          <span className="text-xs font-semibold text-sol-text">
            {isComplete ? "Complete" : in_progress > 0 ? "In Progress" : "Planned"}
          </span>
        </div>
        <span className={`text-xs font-mono font-bold tabular-nums ${isComplete ? "text-sol-green" : "text-sol-text-dim"}`}>
          {pctComplete}%
        </span>
      </div>
      <div className="h-2.5 bg-sol-border/40 rounded-full overflow-hidden mb-3">
        <div className="h-full flex transition-all duration-500">
          <div
            className={`h-full transition-all duration-700 ${isComplete ? "bg-sol-green" : "bg-sol-green/80"}`}
            style={{ width: `${donePct}%` }}
          />
          <div
            className="h-full bg-sol-yellow/60 transition-all duration-500"
            style={{ width: `${ipPct}%` }}
          />
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-sol-green/80" />
          <span className="text-meta text-sol-text-dim tabular-nums">{done} done</span>
        </div>
        {in_progress > 0 && (
          <div className="flex items-center gap-1.5">
            <span className="w-2 h-2 rounded-full bg-sol-yellow/60" />
            <span className="text-meta text-sol-text-dim tabular-nums">{in_progress} active</span>
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rounded-full bg-sol-border/50" />
          <span className="text-meta text-sol-text-dim tabular-nums">{open} open</span>
        </div>
        <span className="text-meta text-sol-text-dim tabular-nums ml-auto">{done}/{total} tasks</span>
      </div>
    </div>
  );
}

export function DriveRoundIndicator({ driveState }: { driveState: { current_round: number; total_rounds: number; rounds: any[] } }) {
  const { current_round, total_rounds, rounds } = driveState;
  if (total_rounds === 0) return null;

  const completedRounds = rounds.length;
  const pct = (completedRounds / total_rounds) * 100;

  return (
    <div className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-sol-violet/8 border border-sol-violet/20">
      <RotateCw className="w-3.5 h-3.5 text-sol-violet flex-shrink-0" />
      <span className="text-xs font-medium text-sol-violet">
        Round {current_round}/{total_rounds}
      </span>
      <div className="flex gap-0.5">
        {Array.from({ length: total_rounds }, (_, i) => {
          const roundNum = i + 1;
          const isCompleted = rounds.some((r: any) => r.round === roundNum);
          const isCurrent = roundNum === current_round && !isCompleted;
          return (
            <div
              key={i}
              className={`w-2 h-2 rounded-full transition-colors ${
                isCompleted
                  ? "bg-sol-green"
                  : isCurrent
                  ? "bg-sol-violet animate-pulse"
                  : "bg-sol-border/40"
              }`}
              title={`Round ${roundNum}${isCompleted ? " (done)" : isCurrent ? " (active)" : ""}`}
            />
          );
        })}
      </div>
      {completedRounds > 0 && completedRounds < total_rounds && (
        <span className="text-meta text-sol-text-dim tabular-nums">
          {Math.round(pct)}%
        </span>
      )}
    </div>
  );
}

// Memoized on its string: the charter can run to hundreds of lines of
// markdown, and the panel renders again on every session push (ct-104810).
const CollapsibleDoc = memo(function CollapsibleDoc({ content }: { content: string }) {
  const [expanded, setExpanded] = useState(false);
  const MAX_HEIGHT = 200;

  return (
    <div className="mb-6 border border-sol-border/30 rounded-lg bg-sol-bg-alt/30 overflow-hidden">
      <div className="relative overflow-hidden" style={expanded ? undefined : { maxHeight: MAX_HEIGHT, ...clipFade() }}>
        <div className="p-6 prose prose-invert prose-sm max-w-none
          prose-headings:text-sol-text prose-headings:font-semibold prose-headings:mt-4 prose-headings:mb-2
          prose-p:text-sol-text-muted prose-p:leading-relaxed
          prose-li:text-sol-text-muted prose-li:marker:text-sol-text-dim
          prose-code:text-sol-cyan prose-code:bg-sol-bg-highlight prose-code:px-1 prose-code:rounded prose-code:text-xs
          prose-strong:text-sol-text prose-a:text-sol-cyan
          [&_pre]:overflow-x-auto [&_pre]:max-w-full">
          <Markdown remarkPlugins={entityRemarkPlugins} components={{ a: EntityAwareLink, code: EntityAwareCode }}>{content}</Markdown>
        </div>
      </div>
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-center gap-1 py-2 text-xs text-sol-text-dim hover:text-sol-text border-t border-sol-border/20 transition-colors"
      >
        <Mark id="entity.doc" labeled><FileText className="w-3 h-3" /></Mark>
        {expanded ? "Collapse document" : "Expand full document"}
        {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
      </button>
    </div>
  );
});

function PlanSessionCard({ session: s }: { session: any }) {
  const outcome = OUTCOME_STYLES[s.outcome_type] || OUTCOME_STYLES.unknown;
  const isActive = s.is_active;
  const project = s.project_path?.split("/").filter(Boolean).pop();
  const duration = s.started_at && s.updated_at ? formatDuration(s.started_at, s.updated_at) : null;
  const time = getRelativeTime(s.updated_at || s.started_at);
  const msgCount = s.message_count || 0;

  return (
    <Link
      href={`/conversation/${s.session_id}`}
      className={`group block border-l-2 ${outcome.border} pl-3 py-2 hover:bg-sol-bg-alt/30 transition-colors rounded-r`}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <span className="font-semibold text-[13px] text-sol-text truncate hover:text-sol-yellow transition-colors">
          {s.title || "Untitled session"}
        </span>
        {isActive && (
          <span className="flex items-center gap-0.5 shrink-0">
            <LivePulseDot className="w-1.5 h-1.5" still />
            <span className="text-mark text-sol-green/60 font-medium uppercase tracking-wider">live</span>
          </span>
        )}
        {project && project !== "unknown" && (
          <span className="font-mono rounded px-1 py-px shrink-0 text-meta bg-sol-bg-alt text-sol-text-muted">
            {project}
          </span>
        )}
        <span className="flex-1" />
        {outcome.label && (
          <span className={`rounded-full px-1.5 py-px shrink-0 font-medium text-meta ${outcome.badge}`}>
            {outcome.label}
          </span>
        )}
        <span className="font-mono text-sol-text-dim tabular-nums shrink-0 whitespace-nowrap text-meta">
          {time}
        </span>
      </div>
      {s.headline && (
        <p className="mt-0.5 text-[12px] text-sol-text-muted leading-snug truncate">
          {s.headline}
        </p>
      )}
      <div className="mt-0.5 flex items-center gap-2 text-meta text-sol-text-dim font-mono">
        {duration && <span>{duration}</span>}
        {msgCount > 0 && <span>{msgCount} msgs</span>}
        {s.git_branch && s.git_branch !== "main" && s.git_branch !== "master" && (
          <span>{s.git_branch}</span>
        )}
      </div>
    </Link>
  );
}

function TaskExecutionDetail({ task }: { task: any }) {
  const hasExec = !!getExecStatusConfig(task.execution_status);
  const hasDetail = task.acceptance_criteria?.length || task.steps?.length || task.execution_concerns || task.files_changed?.length || task.verification_evidence;
  if (!hasDetail && !hasExec) return null;

  return (
    <div className="pl-9 pr-3 pb-2 space-y-2">
      {hasExec && (
        <TaskStatusBadge status={task.execution_status} type="execution" />
      )}
      {task.execution_concerns && (
        <div className="text-xs p-2 rounded bg-sol-yellow/5 border border-sol-yellow/20 text-sol-yellow/80">
          {task.execution_concerns}
        </div>
      )}
      {task.acceptance_criteria?.length > 0 && (
        <div className="space-y-0.5">
          {task.acceptance_criteria.map((ac: string, i: number) => (
            <div key={i} className="flex items-start gap-1.5 text-xs text-sol-text-muted">
              <span className="text-sol-text-dim mt-px">-</span>
              <span>{ac}</span>
            </div>
          ))}
        </div>
      )}
      {task.steps?.length > 0 && (
        <div className="space-y-0.5">
          {task.steps.map((s: any, i: number) => (
            <div key={i} className="flex items-start gap-1.5 text-xs">
              <span className={`mt-px ${s.done ? "text-sol-green" : "text-sol-text-dim"}`}>
                {s.done ? "✓" : String(i + 1)}
              </span>
              <span className={s.done ? "text-sol-text-dim line-through" : "text-sol-text-muted"}>{s.title}</span>
            </div>
          ))}
        </div>
      )}
      {task.files_changed?.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {task.files_changed.map((f: string, i: number) => (
            <span key={i} className="text-meta font-mono px-1 py-px rounded bg-sol-bg-alt text-sol-text-dim">
              {f.split("/").pop()}
            </span>
          ))}
        </div>
      )}
      {(task.estimated_minutes || task.actual_minutes) && (
        <div className="flex items-center gap-2 text-meta text-sol-text-dim">
          {task.estimated_minutes && <span>est: {task.estimated_minutes}m</span>}
          {task.actual_minutes && <span>actual: {task.actual_minutes}m</span>}
        </div>
      )}
      {task.verification_evidence && (
        <div className="text-xs p-2 rounded bg-sol-green/5 border border-sol-green/20 text-sol-green/70 font-mono">
          {task.verification_evidence}
        </div>
      )}
    </div>
  );
}

function TaskSessionCards({ sessions }: { sessions: any[] }) {
  if (!sessions.length) return null;
  return (
    <div className="pl-9 pr-3 pb-2 space-y-1">
      {sessions.map((s: any) => (
        <Link
          key={s._id}
          href={`/conversation/${s.session_id}`}
          className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-sol-bg-alt/40 transition-colors group/session"
        >
          <MessageSquare className="w-3 h-3 text-sol-text-dim/40 flex-shrink-0" />
          <span className="text-xs text-sol-text-muted truncate group-hover/session:text-sol-cyan transition-colors">
            {s.title || "Untitled session"}
          </span>
          {s.is_active && (
            <span className="flex items-center gap-0.5 flex-shrink-0">
              <LivePulseDot className="w-1.5 h-1.5" still />
              <span className="text-mark text-sol-green/60 font-medium uppercase">live</span>
            </span>
          )}
          <span className="flex-1" />
          {s.message_count > 0 && (
            <span className="text-meta text-sol-text-dim font-mono tabular-nums">{s.message_count} msgs</span>
          )}
          <span className="text-meta text-sol-text-dim font-mono tabular-nums">{getRelativeTime(s.updated_at || s.started_at)}</span>
        </Link>
      ))}
    </div>
  );
}

export function OrchestrationHeader({ tasks, sessions }: { tasks: any[]; sessions: any[] }) {
  const taskActiveSessions = usePlanActiveSessions(tasks);
  const activeAgents = tasks.filter((t: any) => taskActiveSessions[t._id]);
  const doneTasks = tasks.filter((t: any) => t.status === "done");
  const blockedTasks = tasks.filter((t: any) => t.execution_status === "blocked" || t.execution_status === "needs_context");
  const concernTasks = tasks.filter((t: any) => t.execution_status === "done_with_concerns");

  const totalActual = tasks.reduce((sum: number, t: any) => sum + (t.actual_minutes || 0), 0);
  const remainingEstimated = tasks
    .filter((t: any) => t.status !== "done" && t.status !== "dropped")
    .reduce((sum: number, t: any) => sum + (t.estimated_minutes || 0), 0);

  if (tasks.length === 0) return null;

  const hasActiveWork = activeAgents.length > 0 || sessions.some((s: any) => s.is_active);

  return (
    <div className={`mb-5 rounded-lg border overflow-hidden ${hasActiveWork ? "border-sol-green/30 bg-sol-green/5" : "border-sol-border/20 bg-sol-bg-alt/20"}`}>
      <div className="px-4 py-3">
        <div className="flex items-center gap-3 mb-2.5">
          <Mark id="plan.view.orchestration" labeled><Zap className={`w-4 h-4 ${hasActiveWork ? "text-sol-green" : "text-sol-text-dim"}`} /></Mark>
          <span className={`text-xs font-semibold uppercase tracking-wider ${hasActiveWork ? "text-sol-green" : "text-sol-text-dim"}`}>
            {hasActiveWork ? "Live Orchestration" : "Orchestration"}
          </span>
          {hasActiveWork && <span className="w-1.5 h-1.5 rounded-full bg-sol-green" />}
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <div className="text-mark text-sol-text-dim uppercase tracking-wider mb-0.5">Agents</div>
            <div className="flex items-center gap-1.5">
              <span className={`text-lg font-semibold tabular-nums ${activeAgents.length > 0 ? "text-sol-green" : "text-sol-text-dim"}`}>
                {activeAgents.length}
              </span>
              <span className="text-meta text-sol-text-dim">
                / {tasks.filter((t: any) => t.status === "in_progress").length} assigned
              </span>
            </div>
          </div>

          <div>
            <div className="text-mark text-sol-text-dim uppercase tracking-wider mb-0.5">Completed</div>
            <div className="flex items-center gap-1.5">
              <span className="text-lg font-semibold tabular-nums text-sol-green">{doneTasks.length}</span>
              <span className="text-meta text-sol-text-dim">/ {tasks.length}</span>
            </div>
          </div>

          <div>
            <div className="text-mark text-sol-text-dim uppercase tracking-wider mb-0.5">Issues</div>
            <div className="flex items-center gap-2">
              {blockedTasks.length > 0 ? (
                <span className="text-lg font-semibold tabular-nums text-sol-red">{blockedTasks.length}</span>
              ) : concernTasks.length > 0 ? (
                <span className="text-lg font-semibold tabular-nums text-sol-yellow">{concernTasks.length}</span>
              ) : (
                <span className="text-lg font-semibold tabular-nums text-sol-text-dim">0</span>
              )}
              {blockedTasks.length > 0 && (
                <span className="text-meta text-sol-red">blocked</span>
              )}
              {concernTasks.length > 0 && blockedTasks.length === 0 && (
                <span className="text-meta text-sol-yellow">concerns</span>
              )}
            </div>
          </div>

          <div>
            <div className="text-mark text-sol-text-dim uppercase tracking-wider mb-0.5">Time</div>
            <div className="flex items-center gap-1.5">
              {remainingEstimated > 0 ? (
                <>
                  <Mark id="plan.time" labeled><Timer className="w-3 h-3 text-sol-text-dim" /></Mark>
                  <span className="text-sm font-semibold tabular-nums text-sol-text">
                    {remainingEstimated < 60 ? `${remainingEstimated}m` : `${Math.floor(remainingEstimated / 60)}h ${remainingEstimated % 60}m`}
                  </span>
                  <span className="text-meta text-sol-text-dim">left</span>
                </>
              ) : totalActual > 0 ? (
                <>
                  <Mark id="plan.time" labeled><Timer className="w-3 h-3 text-sol-green" /></Mark>
                  <span className="text-sm font-semibold tabular-nums text-sol-green">
                    {totalActual < 60 ? `${totalActual}m` : `${Math.floor(totalActual / 60)}h ${totalActual % 60}m`}
                  </span>
                  <span className="text-meta text-sol-text-dim">total</span>
                </>
              ) : (
                <span className="text-sm text-sol-text-dim">--</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {activeAgents.length > 0 && (
        <div className="border-t border-sol-green/15 px-4 py-2.5 bg-sol-green/5">
          <div className="flex flex-wrap gap-2">
            {activeAgents.map((t: any) => (
              <Link
                key={t._id}
                href={`/conversation/${taskActiveSessions[t._id]?.session_id}`}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-sol-green/10 hover:bg-sol-green/20 transition-colors group/agent"
              >
                <LivenessDot state="active" size="xs" />
                <ShortId id={t.short_id} className="text-xs text-sol-text-dim" />
                <span className="text-xs text-sol-green truncate max-w-[200px] group-hover/agent:text-sol-text transition-colors">
                  {t.title}
                </span>
                <ExternalLink className="w-2.5 h-2.5 text-sol-green/50 group-hover/agent:text-sol-green transition-colors flex-shrink-0" />
              </Link>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const NO_SESSIONS: any[] = [];

type PlanActiveTaskRowProps = {
  task: any;
  taskSessions: any[];
  activeSession: any;
  isExpanded: boolean;
  setExpandedTask: (id: string | null) => void;
  cycleStatus: (shortId: string, status: string) => void;
  cyclePriority: (shortId: string, priority: string) => void;
  taskHref: (ref: string) => string;
};

// A row renders again only when what it draws moved: its task, its live
// session, its own sessions (compared row by row, since the list holding them
// is rebuilt on every answer) or its expansion. A push about one session no
// longer repaints the whole list (ct-104810).
const samePlanTaskRow = (a: PlanActiveTaskRowProps, b: PlanActiveTaskRowProps) =>
  a.task === b.task && a.activeSession === b.activeSession && a.isExpanded === b.isExpanded
  && a.setExpandedTask === b.setExpandedTask && a.cycleStatus === b.cycleStatus
  && a.cyclePriority === b.cyclePriority && a.taskHref === b.taskHref
  && a.taskSessions.length === b.taskSessions.length
  && a.taskSessions.every((s, i) => s === b.taskSessions[i]);

const PlanActiveTaskRow = memo(function PlanActiveTaskRow({ task, taskSessions, activeSession, isExpanded, setExpandedTask, cycleStatus, cyclePriority, taskHref }: PlanActiveTaskRowProps) {
  const tc = TASK_STATUS_CONFIG[task.status] || TASK_STATUS_CONFIG.open;
  const TaskIcon = tc.icon;
  const pc = taskPriority(task.priority);
  const PriorityIcon = pc?.icon;
  const hasExec = task.execution_status && !!getExecStatusConfig(task.execution_status);
  const hasDetail = task.acceptance_criteria?.length || task.steps?.length || task.execution_concerns || task.files_changed?.length || taskSessions.length > 0;
  return (
    <div className="border-b border-sol-border/10 last:border-b-0">
      <div className="flex items-center gap-2.5 px-3 py-2 group">
        <button
          onClick={() => cycleStatus(task.short_id, task.status)}
          aria-label={`Status ${tc.label}; cycle`}
          className="flex-shrink-0 p-1 -m-1 hover:scale-110 transition-transform"
        >
          <Mark id={taskStatusMarkId(task.status)} hint="click to cycle"><TaskIcon className={`w-3.5 h-3.5 ${tc.color}`} /></Mark>
        </button>
        {/* The title opens the task; renaming happens on its page. */}
        <Link href={taskHref(task.short_id)} className="flex-1 min-w-0 flex items-center gap-2 group/title">
          <ShortId id={task.short_id} className="text-xs text-sol-text-dim" />
          <span className="text-sm text-sol-text truncate group-hover/title:text-sol-cyan transition-colors">{task.title}</span>
        </Link>
        {activeSession && (
          <ActiveSessionBadge session={activeSession} />
        )}
        {hasExec && (
          <TaskStatusBadge status={task.execution_status} type="execution" className="flex-shrink-0" />
        )}
        {taskSessions.length > 0 && !activeSession && (
          <span className="text-meta text-sol-text-dim flex-shrink-0 font-mono">
            {taskSessions.length} sess
          </span>
        )}
        {/* Fixed slots, so the priority and chevron line up down the list
            whether the mark is an hourglass, one with a count, or nothing. */}
        <span className="w-7 flex justify-end flex-shrink-0">
          <TaskBlockedMark task={task} small />
        </span>
        {PriorityIcon && pc && (
          <button
            onClick={() => cyclePriority(task.short_id, task.priority || "medium")}
            aria-label={`${pc.label} priority; cycle`}
            className="flex-shrink-0 p-1 -m-1 hover:scale-110 transition-transform"
          >
            <Mark id={`task.priority.${taskPriorityLevel(task.priority)}`} hint="click to cycle"><PriorityIcon className={`w-3 h-3 ${pc.color}`} /></Mark>
          </button>
        )}
        {hasDetail ? (
          <button
            onClick={() => setExpandedTask(isExpanded ? null : task._id)}
            aria-label={isExpanded ? "Hide details" : "Show details"}
            aria-expanded={isExpanded}
            className="p-1 -m-1"
          >
            <ChevronRight className={`w-3 h-3 text-sol-text-dim transition-transform ${isExpanded ? "rotate-90" : ""}`} />
          </button>
        ) : (
          <span className="w-3 flex-shrink-0" aria-hidden />
        )}
      </div>
      {isExpanded && (
        <>
          <TaskExecutionDetail task={task} />
          <TaskSessionCards sessions={taskSessions} />
        </>
      )}
    </div>
  );
}, samePlanTaskRow);

export function PlanTaskSection({ planShortId, tasks, sessions }: { planShortId: string; tasks: any[]; sessions: any[] }) {
  const [showAdd, setShowAdd] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [expandedTask, setExpandedTask] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [showFilterBar, setShowFilterBar] = useState(false);
  const updateTask = useInboxStore((s) => s.updateTask);
  const taskActiveSessions = usePlanActiveSessions(tasks);

  // The row's own icon shows the change at once; no toast per click.
  const cycleStatus = useCallback((shortId: string, currentStatus: string) => {
    const idx = TASK_STATUS_CYCLE.indexOf(currentStatus);
    const next = TASK_STATUS_CYCLE[(idx + 1) % TASK_STATUS_CYCLE.length];
    if (next === "done" || next === "dropped") closeTaskWithGuard(shortId, next as "done" | "dropped");
    else updateTask(shortId, { status: next });
  }, [updateTask]);

  const cyclePriority = useCallback((shortId: string, currentPriority: string) => {
    const idx = PRIORITY_CYCLE.indexOf(currentPriority || "medium");
    const next = PRIORITY_CYCLE[(idx + 1) % PRIORITY_CYCLE.length];
    updateTask(shortId, { priority: next });
  }, [updateTask]);
  const taskHref = useTaskHref();

  const handleAdd = useCallback(() => {
    if (!newTitle.trim()) return;
    void createTaskAndAdopt({ title: newTitle.trim(), plan_id: planShortId });
    setNewTitle("");
    setShowAdd(false);
    toast.success("Task created");
  }, [newTitle, planShortId]);

  const sessionsByTask = new Map<string, any[]>();
  const unlinkedSessions: any[] = [];
  for (const s of sessions) {
    if (s.active_task_id) {
      const existing = sessionsByTask.get(s.active_task_id) || [];
      existing.push(s);
      sessionsByTask.set(s.active_task_id, existing);
    } else {
      unlinkedSessions.push(s);
    }
  }

  const matchesFilter = useCallback((task: any) => {
    if (statusFilter && statusFilter !== "all" && task.status !== statusFilter) return false;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const matchTitle = task.title?.toLowerCase().includes(q);
      const matchId = task.short_id?.toLowerCase().includes(q);
      if (!matchTitle && !matchId) return false;
    }
    return true;
  }, [searchQuery, statusFilter]);

  const activeTasks = useMemo(
    () => tasks.filter(t => t.status !== "done" && t.status !== "dropped").filter(matchesFilter),
    [tasks, matchesFilter]
  );
  const doneTasks = useMemo(
    () => tasks.filter(t => t.status === "done" || t.status === "dropped").filter(matchesFilter),
    [tasks, matchesFilter]
  );

  const hasActiveFilter = searchQuery || (statusFilter && statusFilter !== "all");

  return (
    <div className="mb-6">
      <div className="flex items-center justify-between mb-2">
        <h2 className="flex items-center gap-2 text-sm font-medium text-sol-text">
          <Mark id="work.tasks" labeled><CheckCircle2 className="w-4 h-4 text-sol-text-dim" /></Mark>
          Tasks ({tasks.length})
          {sessions.length > 0 && (
            <span className="text-xs text-sol-text-dim font-normal ml-1">
              / {sessions.length} session{sessions.length !== 1 ? "s" : ""}
            </span>
          )}
        </h2>
        <div className="flex items-center gap-1.5">
          {tasks.length > 3 && (
            <button
              onClick={() => setShowFilterBar(!showFilterBar)}
              className={`flex items-center gap-1 text-xs transition-colors p-1 rounded ${
                showFilterBar || hasActiveFilter ? "text-sol-cyan bg-sol-cyan/10" : "text-sol-text-dim hover:text-sol-text"
              }`}
              title="Search and filter tasks"
            >
              <Search className="w-3 h-3" />
            </button>
          )}
          <button
            onClick={() => setShowAdd(!showAdd)}
            className="flex items-center gap-1 text-xs text-sol-cyan hover:text-sol-text transition-colors"
          >
            <Plus className="w-3 h-3" />
            Add
          </button>
        </div>
      </div>

      {showFilterBar && (
        <div className="flex items-center gap-2 mb-2">
          <div className="relative flex-1">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3 h-3 text-sol-text-dim pointer-events-none" />
            <input
              autoFocus
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              placeholder="Filter tasks..."
              className="w-full text-xs pl-7 pr-3 py-1.5 rounded-lg bg-sol-bg-alt border border-sol-border/50 text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-cyan"
            />
          </div>
          <select
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value)}
            className="text-xs px-2 py-1.5 rounded-lg bg-sol-bg-alt border border-sol-border/50 text-sol-text focus:outline-none focus:border-sol-cyan appearance-none cursor-pointer"
          >
            <option value="all">All statuses</option>
            {ALL_TASK_STATUSES.map(s => (
              <option key={s} value={s}>{TASK_STATUS_CONFIG[s]?.label || s}</option>
            ))}
          </select>
          {hasActiveFilter && (
            <button
              onClick={() => { setSearchQuery(""); setStatusFilter("all"); }}
              className="text-meta text-sol-text-dim hover:text-sol-text transition-colors whitespace-nowrap"
            >
              Clear
            </button>
          )}
        </div>
      )}

      {showAdd && (
        <div className="flex gap-2 mb-2">
          <input
            autoFocus
            value={newTitle}
            onChange={e => setNewTitle(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") handleAdd(); if (e.key === "Escape") setShowAdd(false); }}
            placeholder="Task title..."
            className="flex-1 text-sm px-3 py-1.5 rounded-lg bg-sol-bg-alt border border-sol-border/50 text-sol-text placeholder:text-sol-text-dim focus:outline-none focus:border-sol-cyan"
          />
          <Button variant="cyan" size="sm" onClick={handleAdd} disabled={!newTitle.trim()} className="rounded-lg">
            Create
          </Button>
        </div>
      )}

      <div className="border border-sol-border/20 rounded-lg overflow-hidden">
        {activeTasks.map((task: any) => (
          <PlanActiveTaskRow
            key={task._id}
            task={task}
            taskSessions={sessionsByTask.get(task._id.toString()) || NO_SESSIONS}
            activeSession={taskActiveSessions[task._id]}
            isExpanded={expandedTask === task._id}
            setExpandedTask={setExpandedTask}
            cycleStatus={cycleStatus}
            cyclePriority={cyclePriority}
            taskHref={taskHref}
          />
        ))}
        {doneTasks.length > 0 && (
          <>
            <button
              onClick={() => setShowDone(!showDone)}
              className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-sol-text-dim hover:text-sol-text border-b border-sol-border/10 last:border-b-0 transition-colors"
            >
              {showDone ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
              {doneTasks.length} completed
            </button>
            {showDone && doneTasks.map((task: any) => {
              const tc = TASK_STATUS_CONFIG[task.status] || TASK_STATUS_CONFIG.done;
              const TaskIcon = tc.icon;
              const taskSessions = sessionsByTask.get(task._id.toString()) || [];
              const isExpanded = expandedTask === task._id;
              return (
                <div key={task._id} className="border-b border-sol-border/10 last:border-b-0">
                  <div
                    className="flex items-center gap-2.5 px-3 py-2 opacity-50 cursor-pointer hover:opacity-70 transition-opacity"
                    onClick={() => setExpandedTask(isExpanded ? null : task._id)}
                  >
                    <button
                      onClick={(e) => { e.stopPropagation(); cycleStatus(task.short_id, task.status); }}
                      aria-label={`Status ${tc.label}; cycle`}
                      className="flex-shrink-0 hover:scale-110 transition-transform"
                    >
                      <Mark id={taskStatusMarkId(task.status)} hint="click to cycle"><TaskIcon className={`w-3.5 h-3.5 ${tc.color}`} /></Mark>
                    </button>
                    <Link href={taskHref(task.short_id)} onClick={(e) => e.stopPropagation()} className="min-w-0 flex items-center gap-2.5 group/title">
                      <ShortId id={task.short_id} className="text-xs text-sol-text-dim" />
                      <span className="text-sm text-sol-text-muted line-through truncate group-hover/title:text-sol-cyan">{task.title}</span>
                    </Link>
                    {taskSessions.length > 0 && (
                      <span className="text-meta text-sol-text-dim flex-shrink-0 font-mono ml-auto">
                        {taskSessions.length} sess
                      </span>
                    )}
                  </div>
                  {isExpanded && (
                    <>
                      <TaskExecutionDetail task={task} />
                      <TaskSessionCards sessions={taskSessions} />
                    </>
                  )}
                </div>
              );
            })}
          </>
        )}
        {tasks.length === 0 && (
          <div className="px-3 py-4 text-center text-xs text-sol-text-dim">
            No tasks yet
          </div>
        )}
        {hasActiveFilter && activeTasks.length === 0 && doneTasks.length === 0 && tasks.length > 0 && (
          <div className="px-3 py-4 text-center text-xs text-sol-text-dim">
            No tasks match filter
          </div>
        )}
      </div>

      {unlinkedSessions.length > 0 && (
        <div className="mt-3">
          <h3 className="text-xs text-sol-text-dim mb-1.5">General sessions</h3>
          <div className="space-y-1">
            {unlinkedSessions.map((s: any) => (
              <PlanSessionCard key={s._id} session={s} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function OrchestrationTab({ tasks, sessions }: { tasks: any[]; sessions: any[] }) {
  const taskActiveSessions = usePlanActiveSessions(tasks);
  const taskHref = useTaskHref();
  const activeSessions = sessions.filter((s: any) => s.is_active);
  const recentSessions = [...sessions].sort((a: any, b: any) => (b.updated_at || 0) - (a.updated_at || 0));

  const taskTimeline = [...tasks].sort((a: any, b: any) => (b.updated_at || b._creationTime || 0) - (a.updated_at || a._creationTime || 0));

  return (
    <div className="space-y-6">
      <OrchestrationHeader tasks={tasks} sessions={sessions} />

      {activeSessions.length > 0 && (
        <div>
          <h2 className="flex items-center gap-2 text-sm font-medium text-sol-text mb-3">
            <Activity className="w-4 h-4 text-sol-green" />
            Active Sessions
            <span className="text-xs text-sol-green/70 font-normal">({activeSessions.length})</span>
          </h2>
          <div className="space-y-1.5">
            {activeSessions.map((s: any) => (
              <Link
                key={s._id}
                href={`/conversation/${s.session_id}`}
                className="flex items-center gap-3 px-3 py-2.5 rounded-lg border border-sol-green/20 bg-sol-green/5 hover:bg-sol-green/10 transition-colors group/as"
              >
                <span className="w-2 h-2 rounded-full bg-sol-green flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <span className="text-sm text-sol-text group-hover/as:text-sol-green transition-colors truncate block">
                    {s.title || "Untitled session"}
                  </span>
                  <div className="flex items-center gap-2 mt-0.5 text-meta text-sol-text-dim font-mono">
                    {s.message_count > 0 && <span>{s.message_count} msgs</span>}
                    {s.project_path && (
                      <span>{s.project_path.split("/").filter(Boolean).pop()}</span>
                    )}
                    {s.git_branch && s.git_branch !== "main" && (
                      <span className="text-sol-green/70">{s.git_branch}</span>
                    )}
                  </div>
                </div>
                <span className="text-meta text-sol-text-dim font-mono tabular-nums flex-shrink-0">
                  {getRelativeTime(s.updated_at || s.started_at)}
                </span>
                <ExternalLink className="w-3 h-3 text-sol-text-dim/60 group-hover/as:text-sol-green transition-colors flex-shrink-0" />
              </Link>
            ))}
          </div>
        </div>
      )}

      <div>
        <h2 className="flex items-center gap-2 text-sm font-medium text-sol-text mb-3">
          <Layers className="w-4 h-4 text-sol-text-dim" />
          Task Timeline
          <span className="text-xs text-sol-text-dim font-normal">({taskTimeline.length})</span>
        </h2>
        {taskTimeline.length === 0 ? (
          <div className="px-3 py-6 text-center text-xs text-sol-text-dim border border-sol-border/15 rounded-lg">
            No tasks yet
          </div>
        ) : (
          <div className="relative">
            <div className="absolute left-[18px] top-3 bottom-3 w-px bg-sol-border/30" />
            <div className="space-y-0">
              {taskTimeline.map((task: any) => {
                const tc = TASK_STATUS_CONFIG[task.status] || TASK_STATUS_CONFIG.open;
                const TaskIcon = tc.icon;
                const time = task.updated_at ? getRelativeTime(task.updated_at) : task._creationTime ? getRelativeTime(task._creationTime) : "";
                const hasExec = task.execution_status && !!getExecStatusConfig(task.execution_status);

                return (
                  <div key={task._id} className="flex items-start gap-3 py-2 pl-1 pr-3 relative">
                    <div className="relative z-10 flex-shrink-0 mt-0.5 bg-sol-bg rounded-full p-0.5">
                      <Mark id={taskStatusMarkId(task.status)} labeled><TaskIcon className={`w-4 h-4 ${tc.color}`} /></Mark>
                    </div>
                    <div className="flex-1 min-w-0">
                      <Link href={taskHref(task.short_id)} className="flex items-center gap-2 min-w-0 group/title">
                        <ShortId id={task.short_id} className="text-xs text-sol-text-dim" />
                        <span className={`text-sm truncate group-hover/title:text-sol-cyan ${task.status === "done" || task.status === "dropped" ? "text-sol-text-muted line-through" : "text-sol-text"}`}>
                          {task.title}
                        </span>
                      </Link>
                      <div className="flex items-center gap-2 mt-1 flex-wrap">
                        <TaskStatusBadge status={task.status} type="task" />
                        {hasExec && (
                          <TaskStatusBadge status={task.execution_status} type="execution" />
                        )}
                        {taskActiveSessions[task._id] && (
                          <ActiveSessionBadge session={taskActiveSessions[task._id]} />
                        )}
                        {task.actual_minutes && (
                          <span className="text-meta text-sol-text-dim font-mono">
                            {task.actual_minutes}m
                          </span>
                        )}
                      </div>
                    </div>
                    <span className="text-meta text-sol-text-dim font-mono tabular-nums whitespace-nowrap flex-shrink-0 mt-0.5">
                      {time}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {recentSessions.length > 0 && (
        <div>
          <h2 className="flex items-center gap-2 text-sm font-medium text-sol-text mb-3">
            <MessageSquare className="w-4 h-4 text-sol-text-dim" />
            All Sessions
            <span className="text-xs text-sol-text-dim font-normal">({recentSessions.length})</span>
          </h2>
          <div className="space-y-1">
            {recentSessions.map((s: any) => (
              <PlanSessionCard key={s._id} session={s} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function StartWorkflowButton({ workflowId, planId, planTitle }: { workflowId: string; planId: string; planTitle?: string }) {
  const createRun = useMutation(api.workflow_runs.create);
  const [pending, setPending] = useState(false);
  // A run starts paid agent sessions: the press opens the shared review, and
  // only its confirm starts the run.
  const [reviewing, setReviewing] = useState(false);
  const workflow = useWorkflow(reviewing ? workflowId : null);
  const runCost = useRunCost(null);

  const handleClick = useCallback(async () => {
    setPending(true);
    try {
      await createRun({ workflow_id: workflowId, plan_id: planId });
      toast.success("Workflow started");
    } catch (e: any) {
      toast.error(e.message || "Failed to start workflow");
    } finally {
      setPending(false);
    }
  }, [createRun, workflowId, planId]);

  return (
    <div className="mb-5">
      <button
        onClick={() => setReviewing(true)}
        disabled={pending}
        aria-haspopup="dialog"
        className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded border border-sol-cyan/30 text-sol-cyan hover:bg-sol-cyan/10 transition-colors disabled:opacity-50"
      >
        <Play className="w-3.5 h-3.5" />
        {pending ? "Starting..." : "Run workflow"}
      </button>
      {reviewing && (
        <SwitchReview
          ledger={workflowRunLedger({
            name: workflow?.name ?? "workflow",
            subject: planTitle,
            agentSteps: workflowAgentSteps(workflow?.nodes),
            steps: workflowSteps(workflow?.nodes),
          }, runCost)}
          onClose={() => setReviewing(false)}
          onConfirm={() => { setReviewing(false); void handleClick(); }}
        />
      )}
    </div>
  );
}

type PlanTab = "overview" | "orchestration" | "board" | "graph";

/**
 * What happened in git while this plan ran: commits, pushes, pull request
 * moves, reviews and checks on the plan's tasks.
 *
 * It mounts its own feeder and reads the store, so a caller passes the plan id
 * and nothing else. It draws nothing when the plan has no events, which is
 * the common case for a plan that has not reached code yet. Both plan surfaces
 * (this panel and the plan page) render it under their comment timeline.
 */
export function PlanExternalEvents({ planId }: { planId: string }) {
  useSyncPlanExternalEvents(planId);
  const where = useMemo(
    () => (row: ExternalEventRecord) => !!planId && !!row.plan_ids?.includes(planId),
    [planId],
  );
  const events = useExternalEvents(where, externalEventsNewestFirst);
  if (events.length === 0) return null;
  return (
    <div className="mb-6">
      <h2 className="flex items-center gap-2 text-sm font-medium text-sol-text mb-2">
        <GitBranch className="w-4 h-4 text-sol-text-dim" />
        Git &amp; issues ({events.length})
      </h2>
      <div className="space-y-1">
        {events.map((e) => (
          <ExternalEventRow
            key={e._id}
            event={externalEventRowToExternalEvent(e)}
            density="feed"
            omitRefs={["plan_id"]}
          />
        ))}
      </div>
    </div>
  );
}

export function PlanDetailPanel({ planId, closeHref }: { planId: string; /** Where ✕ returns to (the list under this panel). */ closeHref?: string }) {
  const queryPlan = usePlanDetail(planId);
  const teamMembers = useInboxStore(teamMembersOf);
  const currentUser = useInboxStore((s) => s.currentUser);
  const [activeTab, setActiveTab] = useState<PlanTab>("overview");
  const modern = useIsModernStyle();

  // Local-first first paint: while webGet's joins are in flight, the synced
  // plan row plus the live task collection already carry the header, goal,
  // criteria and task list — render those now; the query result replaces the
  // composite wholesale when it lands (author, sessions, doc_content,
  // comments pop in). A NULL answer is an access verdict and never falls
  // back to cache. Selector returns the row ref (stable), not a built object.
  const cachedRow = useInboxStore((s) =>
    queryPlan !== undefined ? null : ((findEntityInStore(s, "plan", planId) as any) ?? null),
  );
  // The share token as the store holds it (setObjectShareLink writes it there
  // first): `undefined` when there is no store row, `null` when revoked.
  const storeShareToken = useInboxStore((s) => {
    const row = lookup(s.plans, planId) as any;
    return row ? ((row.share_token as string | undefined) ?? null) : undefined;
  });
  // The plan's tasks, by the snapshot's list or the cached row's ids.
  const planTaskIds = useMemo(
    () => ((queryPlan as any)?.tasks?.map((t: any) => String(t._id)) ?? (cachedRow?.task_ids ?? []).map(String)) as string[],
    [queryPlan, cachedRow],
  );
  const storeTasks = usePlanStoreTasks(planTaskIds);
  const plan = useMemo(() => {
    if (queryPlan !== undefined) return queryPlan;
    if (!cachedRow) return undefined;
    // Mirror webGet's task join from the store: the plan's units, subtasks
    // excluded (a decomposition never renders as flat peers of its parent).
    const tasks = (cachedRow.task_ids ?? [])
      .map((tid: any) => storeTasks[String(tid)])
      .filter((t: any) => t && !t.parent_id)
      .map((t: any) => ({ ...t, activeSession: null }));
    return { ...cachedRow, tasks };
  }, [queryPlan, cachedRow, storeTasks]);

  // plan.tasks / plan.progress are a server-query snapshot, so optimistic edits
  // (updateTask status/assignee/…) wouldn't show here until the query re-runs.
  // Overlay the live store tasks (canonical helper) so status circles, active/
  // done buckets, assignee avatars and the progress bar all update instantly.
  // Every webGet answer (one per message in any linked session) carries every
  // task and session as a fresh object; keep the unchanged ones' refs so the
  // memoized rows below skip what did not move (ct-104810).
  const snapshotTasks = useStableRows((plan as any)?.tasks);
  const planSessions = useStableRows((plan as any)?.sessions) as any[] | undefined;
  const liveTasks = useMemo(
    () => mergeLiveTasks(snapshotTasks as any[], storeTasks, teamMembers as any[], currentUser as any),
    [snapshotTasks, storeTasks, teamMembers, currentUser],
  );
  const liveProgress = useMemo(() => {
    if (!Array.isArray(liveTasks)) return (plan as any)?.progress;
    return { ...((plan as any)?.progress || {}), ...computePlanProgress(liveTasks) };
  }, [liveTasks, plan]);

  if (plan === undefined) {
    return <AppLoader className="min-h-0 h-48 bg-transparent" size={28} />;
  }

  if (plan === null) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 h-48 text-sol-text-dim">
        <span className="text-sm">Plan not found</span>
        {closeHref && <Link href={closeHref} className="text-xs text-sol-cyan hover:underline">Back to plans</Link>}
      </div>
    );
  }
  const status = STATUS_CONFIG[plan.status] || STATUS_CONFIG.draft;
  const head = { plan, status, storeShareToken, closeHref };

  const hasTasks = (liveTasks || []).length > 0;
  const hasActiveSessions = (planSessions || []).some((s: any) => s.is_active);

  return (
    // The panel is drawn into a fixed-height, clipped stage (DetailSplitLayout),
    // so it owns its scroller.
    <div className="h-full overflow-y-auto">
    {modern && <PlanPanelBar {...head} />}
    <div className="max-w-3xl mx-auto px-6 py-6">
      <div className="mb-6">
        {!modern && <PlanPanelTitleRow {...head} />}
        <div className="flex items-center gap-3 text-xs text-sol-text-dim flex-wrap">
          {plan.author?.image && (
            <AvatarImg src={plan.author.image} className="w-4 h-4 rounded-full" alt="" />
          )}
          {plan.author?.name && <span>{plan.author.name}</span>}
          <ShortId id={plan.short_id} />
          <span>Created {formatTimestamp(plan.created_at)}</span>
          <span>Updated {formatTimestamp(plan.updated_at)}</span>
          {plan.drive_state && plan.drive_state.total_rounds > 0 && (
            <DriveRoundIndicator driveState={plan.drive_state} />
          )}
        </div>
        <PlanOriginSession plan={plan} className="mt-3" />
        <RepositoryLinks planId={plan._id} sessions={planSessions || NO_SESSIONS} conversationIds={plan.conversation_ids || []} />
        {plan.goal && (
          <p className="mt-3 text-sm text-sol-text-muted leading-relaxed">{plan.goal}</p>
        )}
        {plan.acceptance_criteria?.length > 0 && (
          <div className="mt-3">
            <h3 className="text-xs font-medium text-sol-text-dim uppercase tracking-wider mb-1">Acceptance Criteria</h3>
            <ul className="text-sm text-sol-text-muted space-y-0.5">
              {plan.acceptance_criteria.map((c: string, i: number) => (
                <li key={i} className="flex items-start gap-2">
                  <span className="text-sol-text-dim mt-0.5">-</span>
                  <span>{c}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>

      {plan.doc_content && <CollapsibleDoc content={plan.doc_content} />}

      {liveProgress && liveProgress.total > 0 && (
        <PlanProgressBar progress={liveProgress} />
      )}

      {(plan as any).workflow_id && !(plan as any).workflow_run_id && (
        <StartWorkflowButton workflowId={(plan as any).workflow_id} planId={plan._id} planTitle={plan.title} />
      )}

      {(plan as any).workflow_run_id && (
        <div className="mb-5">
          <WorkflowContextPanel workflowRunId={(plan as any).workflow_run_id} />
        </div>
      )}

      {hasTasks && (
        <div className="flex items-center gap-1 mb-5 border-b border-sol-border/15">
          <button
            onClick={() => setActiveTab("overview")}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors border-b-2 -mb-px ${
              activeTab === "overview"
                ? "text-sol-text border-sol-cyan"
                : "text-sol-text-dim border-transparent hover:text-sol-text-muted"
            }`}
          >
            <Mark id="plan.view.overview" labeled><CheckCircle2 className="w-3.5 h-3.5" /></Mark>
            Overview
          </button>
          <button
            onClick={() => setActiveTab("orchestration")}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors border-b-2 -mb-px ${
              activeTab === "orchestration"
                ? "text-sol-text border-sol-cyan"
                : "text-sol-text-dim border-transparent hover:text-sol-text-muted"
            }`}
          >
            <Mark id="plan.view.orchestration" labeled><Zap className={`w-3.5 h-3.5 ${hasActiveSessions ? "text-sol-green" : ""}`} /></Mark>
            Orchestration
            {hasActiveSessions && (
              <span className="w-1.5 h-1.5 rounded-full bg-sol-green" />
            )}
          </button>
          <button
            onClick={() => setActiveTab("board")}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors border-b-2 -mb-px ${
              activeTab === "board"
                ? "text-sol-text border-sol-cyan"
                : "text-sol-text-dim border-transparent hover:text-sol-text-muted"
            }`}
          >
            <Mark id="plan.view.board" labeled><Layers className="w-3.5 h-3.5" /></Mark>
            Board
          </button>
          <button
            onClick={() => setActiveTab("graph")}
            className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium transition-colors border-b-2 -mb-px ${
              activeTab === "graph"
                ? "text-sol-text border-sol-cyan"
                : "text-sol-text-dim border-transparent hover:text-sol-text-muted"
            }`}
          >
            <Mark id="plan.view.graph" labeled><GitBranch className="w-3.5 h-3.5" /></Mark>
            Graph
          </button>
        </div>
      )}

      {activeTab === "graph" ? (
        <PlanGraphView tasks={liveTasks || []} />
      ) : activeTab === "board" ? (
        <PlanBoardView tasks={liveTasks || []} planShortId={plan.short_id} />
      ) : activeTab === "overview" ? (
        <>
          <OrchestrationHeader tasks={liveTasks || []} sessions={planSessions || NO_SESSIONS} />

          <PlanTaskSection planShortId={plan.short_id} tasks={liveTasks || []} sessions={planSessions || NO_SESSIONS} />

          <EntryTimeline entries={plan.comments} />

          <PlanExternalEvents planId={plan._id} />
        </>
      ) : (
        <OrchestrationTab tasks={liveTasks || []} sessions={planSessions || NO_SESSIONS} />
      )}
    </div>
    </div>
  );
}
