"use client";

// One click puts an agent on a task: Start opens a new session with the agent
// the person last chose, Resume wakes the task's last session when it has
// finished and is theirs. The session lands in the sidebar and the surface
// stays where it is: the button turns into the session's chip, so the next
// task can be started from the same place (the end of a session that filed
// several follow-ups). The caret beside it opens the new-session composer on
// the task, for a start with every pick a new session has (ship it among them).

import { useCallback, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { useDefaultAgentType } from "../../hooks/usePinnedAgents";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { AGENT_LAUNCH_OPTIONS } from "@codecast/shared/contracts";
import { AgentTypeIcon } from "../AgentTypeIcon";
import { EntityIdPill } from "../EntityIdPill";
import { RevealHostCtx } from "../../lib/revealHost";
import { useEntityResolution } from "../../lib/entityDisplay";
import { openTaskCompose, type ComposeTask } from "../../lib/taskCompose";
import { filerWorksTask, orderTaskSessions, sessionHoldsTask, taskSessionAction, type TaskSessionRead } from "../../lib/taskSessionAction";

function agentLabelOf(agentType: string): string {
  return AGENT_LAUNCH_OPTIONS.find((a: { convexType: string }) => a.convexType === agentType)?.label ?? "Agent";
}

/** A session reference as a plain chip: the pill's look without its
 *  open-here caret, which has no band to open into on a card. */
export function SessionChip({ id }: { id: string }) {
  return (
    <RevealHostCtx.Provider value={null}>
      <span className="inline-flex items-center whitespace-nowrap">
        <EntityIdPill type="session" id={id} compact />
      </span>
    </RevealHostCtx.Provider>
  );
}

/** Reports one session as its own pill reads it, so a session this window
 *  has not cached still counts. Only once its status is known: an unresolved
 *  session is unknown, not finished. A session the server will not show the
 *  viewer (a teammate's private one, a deleted one) is reported hidden: the
 *  store's copy of it may be stale, so it says nothing about who holds the task. */
function SessionProbe({ id, onRead }: { id: string; onRead: (read: TaskSessionRead) => void }) {
  const { entity, status, served, denied } = useEntityResolution(id, "session");
  const updated = entity?.updated_at ?? 0;
  // A 30-day window needs no ticking clock: the read at render is enough.
  const live = !denied && sessionHoldsTask(status, updated, Date.now());
  const own = !denied && !!entity?.is_own;
  const messages = entity?.message_count ?? 0;
  const agentType: string | undefined = entity?.agent_type;
  // A store copy with no status (a seed from another collection) says nothing
  // about liveness yet: wait for the server rather than read it as finished.
  const ready = !!served || (!!entity && status !== undefined);
  useWatchEffect(() => {
    if (ready) onRead({ _id: id, live, updated, own, messages, agentType, hidden: denied });
  }, [ready, id, live, updated, own, messages, agentType, denied, onRead]);
  return null;
}

/** The task's linked sessions and what one press does. The session that filed
 *  it is shown, but holds and resumes the task only when it works it
 *  (filerWorksTask). `top` is the chip the card shows; `worker` the first
 *  session working the task, which decides the press and is what Resume wakes. */
function useTaskSessionAction(task: { _id?: string; conversation_ids?: string[] | null; created_from_conversation?: string | null; linked_conversations?: Array<{ _id: string; is_owner?: boolean }> | null; status?: string | null; cause?: unknown } | null | undefined) {
  // The session this surface just started or resumed leads, live, before its row says so.
  const [pressedId, setPressedId] = useState<string | null>(null);
  const [reads, setReads] = useState<Record<string, TaskSessionRead>>({});
  const onRead = useCallback((read: TaskSessionRead) => {
    setReads((prev) => {
      const was = prev[read._id];
      if (was && was.live === read.live && was.updated === read.updated && was.own === read.own && was.messages === read.messages && was.agentType === read.agentType && was.hidden === read.hidden) return prev;
      return { ...prev, [read._id]: read };
    });
  }, []);
  // The filer's binding, read narrowly so its heartbeats re-render nothing.
  const origin = task?.created_from_conversation ? String(task.created_from_conversation) : null;
  const originTaskId = useInboxStore((s) => (origin ? (s.sessions[origin] as any)?.active_task?._id : undefined));
  const originHasRefs = useInboxStore((s) => (origin ? !!s.sessions[origin] && "active_task" in (s.sessions[origin] as any) : false));
  const filerId = task && origin && !filerWorksTask(task, originHasRefs ? { active_task: originTaskId ? { _id: originTaskId } : null } : undefined) ? origin : null;
  const linked = (task?.conversation_ids ?? []).map(String);
  const ids = pressedId && !linked.includes(pressedId) ? [pressedId, ...linked] : linked;
  const { sessions, settled } = orderTaskSessions(ids, reads, pressedId, filerId);
  const worker = sessions.find((s) => !s.filer) ?? null;
  return {
    probes: ids.map((id) => <SessionProbe key={id} id={id} onRead={onRead} />),
    top: sessions[0] ?? null,
    worker,
    rest: Math.max(0, sessions.length - 1),
    action: settled ? taskSessionAction(task, worker) : null,
    pressedId,
    onPressed: setPressedId,
  };
}

/** Start or Resume, in the shape of the surface's other buttons (28px, 8px
 *  radius, 12px semibold), with the agent's own glyph. Its caret opens the
 *  new-session composer bound to the task, for a new session with every pick
 *  (agent, machine, checkout, ship it): lib/taskCompose. */
export function TaskSessionButton({ action, task, session, onPressed }: {
  action: "start" | "resume";
  task: ComposeTask;
  session: TaskSessionRead | null;
  onPressed: (conversationId: string) => void;
}) {
  const shortId = task.short_id;
  const defaultAgent = useDefaultAgentType();
  const [busy, setBusy] = useState(false);
  const agentType = action === "resume" ? session?.agentType ?? defaultAgent : defaultAgent;
  const label = agentLabelOf(agentType);

  const press = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (busy) return;
    const store = useInboxStore.getState();
    if (action === "resume" && session) {
      onPressed(session._id);
      store.resumeSession(session._id).catch((err: any) => toast.error(`Couldn't resume ${label}: ${err?.message ?? "failed"}`));
      return;
    }
    // The server picks the machine and repo and names the new session, so the
    // press waits for its id (the same start the agent picker runs).
    setBusy(true);
    Promise.resolve(store.assignTaskToAgent(shortId, agentType))
      .then((res: any) => {
        setBusy(false);
        if (res?.conversationId) onPressed(String(res.conversationId));
      })
      .catch((err: any) => {
        setBusy(false);
        toast.error(`Couldn't start ${label}: ${err?.message ?? "failed"}`);
      });
  }, [busy, action, session, shortId, agentType, label, onPressed]);

  const verb = action === "resume" ? "Resume" : "Start";
  return (
    <span className="inline-flex h-7 shrink-0 items-stretch overflow-hidden rounded-lg bg-sol-blue text-white">
      <button
        type="button"
        onClick={press}
        disabled={busy}
        data-task-session-action={action}
        title={action === "resume" ? `Resume the last ${label} session on this task` : `Start a ${label} session on this task`}
        className="inline-flex items-center gap-1.5 px-2.5 text-[12px] font-semibold hover:bg-white/10 disabled:opacity-80"
      >
        {busy
          ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
          : <AgentTypeIcon agentType={agentType} className="h-3.5 w-3.5" mono />}
        {busy ? "Starting" : verb}
      </button>
      <button
        type="button"
        onClick={(e) => { e.preventDefault(); e.stopPropagation(); openTaskCompose(task, { agentType }); }}
        data-task-session-options
        title="Start with options: agent, machine, checkout, ship it"
        aria-label="Start with options"
        className="inline-flex items-center border-l border-white/25 px-1.5 hover:bg-white/10"
      >
        <ChevronDown className="h-3.5 w-3.5" />
      </button>
    </span>
  );
}

/** The task page header's control: Start or Resume, then the session's chip
 *  once pressed. Nothing while a session holds the task (its section below
 *  the header shows it). */
export function TaskHeadSessionControl({ task }: { task: any }) {
  const { probes, worker, action, pressedId, onPressed } = useTaskSessionAction(task);
  return (
    <>
      {probes}
      {pressedId
        ? <SessionChip id={pressedId} />
        : action && task.short_id && <TaskSessionButton action={action} task={task} session={worker} onPressed={onPressed} />}
    </>
  );
}

/** The hover card's band for a task: on the left the session working it (one
 *  chip, "+N" for the rest); on the right Start or Resume beside Open. */
export function TaskCardBand({ task, open }: { task: any; open: React.ReactNode }) {
  const { probes, top, worker, rest, action, onPressed } = useTaskSessionAction(task);
  return (
    <div className="flex items-center justify-between gap-2 border-t border-sol-border/60 px-3 py-1.5" onClick={(e) => e.stopPropagation()}>
      {probes}
      <span className="inline-flex min-w-0 items-center gap-1.5 text-meta">
        {top && <SessionChip id={top._id} />}
        {rest > 0 && (
          <span className="text-sol-text-dim tabular-nums" title={`${rest} more ${rest === 1 ? "session" : "sessions"}`}>+{rest}</span>
        )}
      </span>
      <span className="inline-flex shrink-0 items-center gap-1.5">
        {action && task.short_id && <TaskSessionButton action={action} task={task} session={worker} onPressed={onPressed} />}
        {open}
      </span>
    </div>
  );
}
