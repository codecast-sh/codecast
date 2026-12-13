"use client";

// One click puts an agent on a task: Start opens a new session with the agent
// the person last chose, Resume wakes the task's last session when it has
// finished and is theirs. The session lands in the sidebar and the surface
// stays where it is: the button turns into the session's chip, so the next
// task can be started from the same place (the end of a session that filed
// several follow-ups).

import { useCallback, useEffect, useState } from "react";
import { ChevronDown, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { useInboxStore } from "../../store/inboxStore";
import { useDefaultAgentType } from "../../hooks/usePinnedAgents";
import { AGENT_LAUNCH_OPTIONS } from "@codecast/shared/contracts";
import { AgentTypeIcon } from "../AgentTypeIcon";
import { EntityIdPill } from "../EntityIdPill";
import { RevealHostCtx } from "../../lib/revealHost";
import { useEntityResolution } from "../../lib/entityDisplay";

export function agentLabelOf(agentType: string): string {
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

/** What one press does for a task: nothing while a session is live (it holds
 *  the task), Resume when the last session finished and the viewer runs it,
 *  else Start. Done, dropped and line-problem tasks take neither: a line
 *  problem is run by its line (learning-loop.md LL5). */
export type TaskSessionAction = "start" | "resume" | null;

export type TaskSessionRead = { _id: string; live: boolean; updated: number; own: boolean; messages: number; agentType?: string };

export function taskSessionAction(
  task: { status?: string | null; cause?: unknown } | null | undefined,
  top: TaskSessionRead | null | undefined,
): TaskSessionAction {
  if (!task || task.status === "done" || task.status === "dropped" || task.cause) return null;
  if (top?.live) return null;
  // A session with no messages never started an agent, so there is nothing to resume.
  if (top && top.own && top.messages > 0) return "resume";
  return "start";
}

/** Reports one session as its own pill reads it, so a session this window
 *  has not cached still counts. Only once the row is in hand: an unresolved
 *  session is unknown, not finished. */
function SessionProbe({ id, onRead }: { id: string; onRead: (read: TaskSessionRead) => void }) {
  const { entity, status, served } = useEntityResolution(id, "session");
  const live = status === "active";
  const updated = entity?.updated_at ?? 0;
  const own = !!entity?.is_own;
  const messages = entity?.message_count ?? 0;
  const agentType: string | undefined = entity?.agent_type;
  const ready = !!entity || !!served;
  useEffect(() => {
    if (ready) onRead({ _id: id, live, updated, own, messages, agentType });
  }, [ready, id, live, updated, own, messages, agentType, onRead]);
  return null;
}

/** The task's linked sessions (live first, then most recent) and what one
 *  press does. `conversation_ids` are the sessions that worked the task; the
 *  session that filed it is not one of them. */
export function useTaskSessionAction(task: { conversation_ids?: string[] | null; status?: string | null; cause?: unknown } | null | undefined) {
  // The session this surface just started or resumed leads, live, before its row says so.
  const [pressedId, setPressedId] = useState<string | null>(null);
  const [reads, setReads] = useState<Record<string, TaskSessionRead>>({});
  const onRead = useCallback((read: TaskSessionRead) => {
    setReads((prev) => {
      const was = prev[read._id];
      if (was && was.live === read.live && was.updated === read.updated && was.own === read.own && was.messages === read.messages && was.agentType === read.agentType) return prev;
      return { ...prev, [read._id]: read };
    });
  }, []);
  const linked = (task?.conversation_ids ?? []).map(String);
  const ids = pressedId && !linked.includes(pressedId) ? [pressedId, ...linked] : linked;
  const sessions = ids
    .map((id): TaskSessionRead => (id === pressedId ? { ...(reads[id] ?? { _id: id, own: true, messages: 0 }), live: true, updated: Infinity } : reads[id] ?? { _id: id, live: false, updated: 0, own: false, messages: 0 }))
    .sort((a, b) => Number(b.live) - Number(a.live) || b.updated - a.updated);
  const settled = ids.every((id) => id === pressedId || id in reads);
  const top = sessions[0] ?? null;
  return {
    probes: ids.map((id) => <SessionProbe key={id} id={id} onRead={onRead} />),
    top,
    rest: Math.max(0, sessions.length - 1),
    action: settled ? taskSessionAction(task, top) : null,
    pressedId,
    onPressed: setPressedId,
  };
}

/** Start or Resume, in the shape of the surface's other buttons (28px, 8px
 *  radius, 12px semibold), with the agent's own glyph. `onPick` adds a caret
 *  that opens the agent picker for a new session with another agent. */
export function TaskSessionButton({ action, shortId, session, onPick, onPressed }: {
  action: "start" | "resume";
  shortId: string;
  session: TaskSessionRead | null;
  onPick?: () => void;
  onPressed: (conversationId: string) => void;
}) {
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
      {onPick && (
        <button
          type="button"
          onClick={(e) => { e.preventDefault(); e.stopPropagation(); onPick(); }}
          title="Start with another agent"
          aria-label="Start with another agent"
          className="inline-flex items-center border-l border-white/25 px-1.5 hover:bg-white/10"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      )}
    </span>
  );
}

/** The task page header's control: Start or Resume, then the session's chip
 *  once pressed. Nothing while a session holds the task (its section below
 *  the header shows it). */
export function TaskHeadSessionControl({ task, onPick }: { task: any; onPick?: () => void }) {
  const { probes, top, action, pressedId, onPressed } = useTaskSessionAction(task);
  return (
    <>
      {probes}
      {pressedId
        ? <SessionChip id={pressedId} />
        : action && task.short_id && <TaskSessionButton action={action} shortId={task.short_id} session={top} onPick={onPick} onPressed={onPressed} />}
    </>
  );
}

/** The hover card's band for a task: on the left the session working it (one
 *  chip, "+N" for the rest); on the right Start or Resume beside Open. */
export function TaskCardBand({ task, open }: { task: any; open: React.ReactNode }) {
  const { probes, top, rest, action, onPressed } = useTaskSessionAction(task);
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
        {action && task.short_id && <TaskSessionButton action={action} shortId={task.short_id} session={top} onPressed={onPressed} />}
        {open}
      </span>
    </div>
  );
}
