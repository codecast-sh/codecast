"use client";

// The calls page with no call open: what each recent call asked for and what
// came of it. One row per ask (a task pulled from the call, or a summary
// action item nobody filed): a dot for where it stands, its title, and who
// holds it. The totals at the top filter the board to one group, so "what
// did nobody pick up" is one press; a long call folds after a few rows.
// Each row ends in whose the ask is and where it stands on their priorities
// ("◎ Samvit #2"), or just their name when no priority took it up; a call
// lists the asks on someone's list first. The header says when someone's
// priorities are still taking the call in.

import { useMemo, useState, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { Check, ChevronDown, FileText, Loader2, Plus, Target } from "lucide-react";
import { callPathRef, isRecRoomKey } from "@codecast/shared/contracts";
import { PriorityChipLink } from "../inbox/PriorityRankChip";
import { EntityIdPill } from "../EntityIdPill";
import { taskFacePath } from "../../lib/workUnit";
import { useCollectionRows } from "../../hooks/useCollectionRows";
import { useActiveWorkspaceKey, useWorkspaceCollection } from "../../hooks/useWorkspaceCollection";
import { useInboxStore, useMyUserId } from "../../store/inboxStore";
import { callTitle } from "../../lib/calls/roomLabels";
import { fmtClock } from "../triggerCadence";
import type { WorkspaceKey } from "../../lib/workspaceScope";
import { buildFollowThrough, placeLine, placeOf, standingOf, type CallsWaiting, type FollowCall, type FollowItem, type FollowStage } from "../../lib/calls/followThrough";
import { useCallsWaiting, usePriorities, usePriorityWrites } from "../../hooks/usePriorities";
import { useNowWhen } from "../../hooks/useCoarseNow";
import { firstName } from "./speakers";
import { callTaskWorkspace, makeCallTask, useOpenTask } from "./CallTasks";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { priorityMoveTargets } from "../../lib/priorityMoveTargets";
import { priorityOfTask } from "../../lib/taskPriorityLink";
import { PRIORITY_SESSIONS_EXPERIMENT, type PriorityRow } from "@codecast/shared/contracts/priorities";
import type { PriorityCreate } from "../../lib/priorities";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { priorityCreateLedger } from "../consequential/priorityCreateLedger";

const WINDOW_MS = 14 * 24 * 3600_000;

/** The four places an ask can be, as a person sorts them: nobody has it as a
 *  task yet, it is filed but untouched, someone is on it, or it is done. The
 *  finer stages stay on each row's dot title. */
type Group = "untasked" | "waiting" | "moving" | "done";

const GROUPS: { key: Group; label: string; color: string; stages: FollowStage[] }[] = [
  { key: "untasked", label: "No task", color: "var(--sol-red)", stages: ["unfiled", "guessed"] },
  { key: "waiting", label: "Not started", color: "var(--sol-yellow)", stages: ["filed"] },
  { key: "moving", label: "In progress", color: "var(--sol-blue)", stages: ["working", "deciding", "review"] },
  { key: "done", label: "Done", color: "var(--sol-green)", stages: ["done"] },
];

const STAGE_WORDS: Record<FollowStage, string> = {
  unfiled: "No task",
  guessed: "Maybe filed",
  filed: "Not started",
  working: "Working",
  deciding: "Needs a decision",
  review: "In review",
  done: "Done",
  dropped: "Dropped",
};

/**
 * Whose an ask is and how much it matters to them, at the row's right edge. On someone's list: one badge with the
 * inbox priority chip's look and behaviour (PriorityChipLink), "◎ Samvit #2" (grey "◎ Ashot · done" once that
 * priority holds no rank), with "+N" before it when other people's lists hold it too. On nobody's list: the owner's
 * first name in plain text, or "No one".
 */
function Standing({ item }: { item: FollowItem }) {
  const { owner, priority: p, others } = standingOf(item);
  const name = owner ? firstName(owner) : "No one";
  if (!p) {
    return (
      <span className={`max-w-36 shrink-0 truncate pr-1.5 text-right text-meta ${owner ? "text-sol-text-muted" : "text-sol-text-dim"}`} data-standing="none">
        {name}
      </span>
    );
  }
  return (
    <span className="flex max-w-36 shrink-0 items-center justify-end gap-1" data-standing={p.short_id} data-priority-rank={p.rank ?? undefined}>
      {others.length > 0 && (
        <span className="shrink-0 text-meta text-sol-text-dim" title={others.map(placeLine).join("\n")}>
          +{others.length}
        </span>
      )}
      <PriorityChipLink shortId={p.short_id} neutral={p.rank == null} label={placeLine(p)}>
        <Target className="size-3 shrink-0" aria-hidden />
        <span className="min-w-0 truncate">{name}</span>
        <span className="shrink-0 tabular-nums">{placeOf(p)}</span>
      </PriorityChipLink>
    </span>
  );
}

const groupOf = (stage: FollowStage) => GROUPS.find((g) => g.stages.includes(stage));

/** Asks a call shows before "N more". */
const FOLD = 4;

const taskSig = (t: any) =>
  `${t.from_call ?? ""}|${t.status}|${t.title}|${t.assignee ?? ""}|${(t.conversation_ids ?? []).length}|${t.updated_at ?? ""}`;
const hasTask = (d: any) => !!d.task_id;
const decisionSig = (d: any) => `${d.task_id}|${d.status}|${d.short_id ?? ""}`;
const titleSig = (d: any) => d.title ?? "";

const ACTION = "flex shrink-0 items-center gap-1 rounded px-1 text-meta text-sol-text-dim hover:text-sol-text focus-visible:text-sol-text";

/** A New priority the person is confirming: what it sends, and what it is made from. */
type CreateAsk = PriorityCreate & { from?: string };

/**
 * A task's priority on the viewer's list, picked from a menu: one of their open priorities in the task's workspace
 * (the one holding it checked), or a new priority made from the task (`onCreate` opens its confirm).
 */
function TaskPriorityMenu({ task, priorities, onOpenChange, onCreate }: { task: any; priorities: PriorityRow[]; onOpenChange: (open: boolean) => void; onCreate: (ask: CreateAsk) => void }) {
  const writes = usePriorityWrites();
  const workspace = task.workspace as string | undefined;
  // A priority made a moment ago has no pri-N until the server's row lands: nothing can be moved onto it yet.
  const targets = (priorityMoveTargets(priorities, null, workspace)[0]?.targets ?? []).filter((t) => !t.id.startsWith("local-priority-"));
  const held = priorityOfTask(priorities, task);
  const from = held?.mine ? held : null;
  if (!workspace) return null;
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button type="button" className={ACTION} title={`Put ${task.short_id} on one of your priorities, or make it one`}>
          <Target className="h-3 w-3" /> Priority <ChevronDown className="h-3 w-3" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[220px] max-w-[340px]">
        {targets.length > 0 && <DropdownMenuLabel className="text-meta font-normal text-sol-text-dim">Add to priority</DropdownMenuLabel>}
        {targets.map((t) => (
          <DropdownMenuItem
            key={t.shortId}
            data-priority-target={t.shortId}
            onSelect={() => { if (from?.short_id !== t.shortId) writes.moveTask(task.short_id, from?.short_id ?? "", t.shortId); }}
          >
            <span className="w-6 shrink-0 tabular-nums text-sol-text-dim">#{t.rank}</span>
            <span className="min-w-0 flex-1 truncate">{t.title}</span>
            {from?.short_id === t.shortId && <Check className="size-3.5 shrink-0 text-sol-cyan" />}
          </DropdownMenuItem>
        ))}
        {targets.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem data-priority-new onSelect={() => onCreate({ workspace, title: task.title, task: task.short_id, from: from?.short_id })}>
          <Plus className="size-3.5 shrink-0" /> New priority from this task
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ItemRow({ item, call, priorities }: { item: FollowItem; call: any; priorities: PriorityRow[] }) {
  const openTask = useOpenTask();
  const writes = usePriorityWrites();
  const me = useMyUserId();
  // An open menu keeps the row's actions up after the pointer leaves for it.
  const [menuOpen, setMenuOpen] = useState(false);
  // A New priority waiting on its confirm: for someone in the priority-sessions rollout, it starts its own agent (convex prioritySessionGate).
  const [creating, setCreating] = useState<CreateAsk | null>(null);
  const startsAgent = useInboxStore((s) => !!(s.currentUser as { experiments?: string[] } | null)?.experiments?.includes(PRIORITY_SESSIONS_EXPERIMENT));
  const t = item.task;
  const color = groupOf(item.stage)?.color ?? "var(--sol-text-dim)";
  const decision = item.stage === "deciding" ? item.decisions[0]?.short_id : null;
  const askWorkspace = item.raw ? callTaskWorkspace(call, me ? String(me) : "") : null;
  return (
    <li className={`group flex min-h-[30px] items-center gap-2.5 px-4 hover:bg-sol-bg-alt/40 ${item.stage === "dropped" ? "opacity-50" : ""}`}>
      <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: color }} title={STAGE_WORDS[item.stage]} />
      {t ? (
        <a
          href={taskFacePath(t)}
          onClick={(e: MouseEvent) => openTask(e, t)}
          title={`${t.short_id} · ${STAGE_WORDS[item.stage]}`}
          className="min-w-0 truncate text-[12.5px] text-sol-text hover:underline"
        >
          {t.title}
        </a>
      ) : (
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[12.5px] text-sol-text-muted">{item.title}</span>
          {item.guess && (
            <a
              href={taskFacePath(item.guess)}
              onClick={(e) => openTask(e, item.guess)}
              title={`Reads like ${item.guess.short_id}: ${item.guess.title}`}
              className="shrink-0 font-mono text-meta text-sol-orange hover:underline"
            >
              {item.guess.short_id}?
            </a>
          )}
        </span>
      )}
      {decision && <EntityIdPill shortId={decision} compact />}
      <span className="flex-1" />
      <span
        data-row-actions
        className={`flex shrink-0 items-center gap-2 transition-opacity focus-within:opacity-100 group-hover:opacity-100 ${menuOpen ? "opacity-100" : "opacity-0"}`}
      >
        {item.raw && (
          <button
            type="button"
            onClick={() => makeCallTask(call, item.raw!)}
            title={item.guess ? `File this ask as its own task, apart from ${item.guess.short_id}` : "File this ask as a task on the call"}
            className={ACTION}
          >
            <Plus className="h-3 w-3" /> Make task
          </button>
        )}
        {item.raw && askWorkspace && !item.priorities.some((p) => p.mine) && (
          <button
            type="button"
            onClick={() => setCreating({ workspace: askWorkspace, title: item.title, from_call: String(call._id), call_item: item.raw })}
            title="Make this ask one of your priorities"
            className={ACTION}
          >
            <Target className="h-3 w-3" /> Make priority
          </button>
        )}
        {t && item.stage !== "dropped" && <TaskPriorityMenu task={t} priorities={priorities} onOpenChange={setMenuOpen} onCreate={setCreating} />}
      </span>
      <Standing item={item} />
      {creating && (
        <SwitchReview
          ledger={priorityCreateLedger(creating.title, creating.task ? { task: creating.task } : { ask: true }, startsAgent)}
          onClose={() => setCreating(null)}
          onConfirm={() => { writes.create(creating); setCreating(null); }}
        />
      )}
    </li>
  );
}

function CallBlock({ fc, filter, priorities }: { fc: FollowCall; filter: Group | null; priorities: PriorityRow[] }) {
  const { call, counts } = fc;
  const [open, setOpen] = useState(false);
  const stages = filter ? GROUPS.find((g) => g.key === filter)!.stages : null;
  const keep = (i: FollowItem) => !stages || stages.includes(i.stage);
  // fc.items already lists the asks on someone's list first (rankedFirst).
  const items = fc.items.filter(keep);
  const shown = open ? items : items.slice(0, FOLD);
  const hidden = items.length - shown.length;
  const title = useInboxStore((s) => callTitle(call, s as any));
  const people = (call.participants ?? []).map((p: any) => firstName(p.name)).join(", ");
  const total = fc.items.length - counts.dropped;
  return (
    <section className="py-2">
      <header className="flex items-baseline gap-2.5 px-4 pb-1 pt-2">
        <Link href={`/calls/${callPathRef(call)}`} className="min-w-0 truncate text-[13px] font-medium text-sol-text hover:underline">
          {title}
        </Link>
        <span className="shrink-0 text-meta text-sol-text-dim">{fmtClock(call.started_at)}</span>
        <span className="min-w-0 truncate text-meta text-sol-text-dim">{people}</span>
        <span className="flex-1" />
        {call.summary_status === "failed" && <span className="shrink-0 text-meta text-sol-red">No summary</span>}
        {fc.allocating.length > 0 && (
          <span className="flex shrink-0 items-center gap-1 text-meta text-sol-text-dim" title={fc.allocating.map(firstName).join(", ")} data-allocating>
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
            Allocating priorities
          </span>
        )}
        {fc.sweepDocs.length > 0 && <span className="flex shrink-0 items-center gap-1 whitespace-nowrap text-meta">{fc.sweepDocs.map((d) => (
          <EntityIdPill key={d._id} type="doc" id={String(d._id)} compact fallback={<FileText className="h-3 w-3" />} />
        ))}</span>}
        {total > 0 && (
          <span className="shrink-0 text-meta tabular-nums text-sol-text-dim">
            {counts.done}/{total} done
          </span>
        )}
      </header>
      {fc.items.length === 0 ? (
        <p className="px-4 text-meta text-sol-text-dim">No action items</p>
      ) : (
        <ul>
          {shown.map((it) => <ItemRow key={it.key} item={it} call={call} priorities={priorities} />)}
          {items.length > FOLD ? (
            <li>
              <button
                type="button"
                onClick={() => setOpen(!open)}
                className="px-4 py-1 pl-8 text-meta text-sol-text-dim hover:text-sol-text"
              >
                {open ? "Show fewer" : `${hidden} more`}
              </button>
            </li>
          ) : null}
        </ul>
      )}
    </section>
  );
}

/** Which waits are still running at `t`. */
const waitsAt = (waiting: CallsWaiting, t: number) =>
  Object.entries(waiting).flatMap(([call, people]) => Object.entries(people).filter(([, until]) => until > t).map(([who]) => `${call}:${who}`)).join(",");

export function CallFollowThrough({ calls, fallback }: { calls: any[]; fallback: ReactNode }) {
  const workspace = useActiveWorkspaceKey();
  const me = useMyUserId();
  const tasks = useWorkspaceCollection<any>("tasks", taskSig, workspace);
  const teamDocs = useWorkspaceCollection<any>("docs", titleSig, workspace);
  const myDocs = useWorkspaceCollection<any>("docs", titleSig, (me ? `user:${me}` : null) as WorkspaceKey | null);
  const decisions = useCollectionRows<any>("sessionDecisions", { where: hasTask, sig: decisionSig });
  // Read from the store the sync host polls every minute (useSyncInboxPriorities), never the live list, which
  // re-runs on every streamed message (hooks/usePriorityFeeds): a priority the pass just made lands within a minute.
  const priorities = usePriorities();
  const [filter, setFilter] = useState<Group | null>(null);

  const recent = useMemo(() => {
    const since = Date.now() - WINDOW_MS;
    return calls.filter(
      (c) => c.status !== "live" && !isRecRoomKey(c.room_key) && (c.started_at ?? 0) >= since && `team:${c.team_id}` === workspace,
    );
  }, [calls, workspace]);
  const callIds = useMemo(() => recent.map((c) => String(c._id)), [recent]);
  const waiting = useCallsWaiting(workspace, callIds);
  // A wait with a clock (a listener run that never showed up) ends on its own: re-read when one runs out.
  const now = useNowWhen((t) => waitsAt(waiting, t), 30_000);
  const board = useMemo(
    () => buildFollowThrough(recent, tasks, decisions, [...teamDocs, ...myDocs], priorities, waiting, now),
    [recent, tasks, decisions, teamDocs, myDocs, priorities, waiting, now],
  );

  const totals = useMemo(() => {
    const out = { untasked: 0, waiting: 0, moving: 0, done: 0 } as Record<Group, number>;
    for (const fc of board) for (const g of GROUPS) for (const st of g.stages) out[g.key] += fc.counts[st];
    return out;
  }, [board]);
  // A call with no asks has nothing to follow; the list beside the board has it.
  const shown = filter
    ? board.filter((fc) => GROUPS.find((g) => g.key === filter)!.stages.some((st) => fc.counts[st] > 0))
    : board.filter((fc) => fc.items.length > 0);
  if (!board.some((fc) => fc.items.length > 0)) return <>{fallback}</>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-1 gap-y-2 border-b border-sol-border/20 px-4 py-2.5">
        <h2 className="mr-auto text-sm font-medium text-sol-text">Action items, last 14 days</h2>
        {GROUPS.filter((g) => totals[g.key] > 0).map((g) => (
          <button
            key={g.key}
            type="button"
            aria-pressed={filter === g.key}
            onClick={() => setFilter(filter === g.key ? null : g.key)}
            className={`flex items-center gap-1.5 rounded-md px-2 py-1 text-meta transition-colors ${
              filter === g.key ? "bg-sol-bg-alt text-sol-text" : "text-sol-text-muted hover:bg-sol-bg-alt/60"
            } modern:h-control-sm modern:rounded-control modern:py-0`}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: g.color }} />
            <span className="tabular-nums text-sol-text">{totals[g.key]}</span>
            {g.label}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 divide-y divide-sol-border/15 overflow-y-auto">
        {shown.map((fc) => (
          <CallBlock key={fc.call._id} fc={fc} filter={filter} priorities={priorities} />
        ))}
      </div>
    </div>
  );
}
