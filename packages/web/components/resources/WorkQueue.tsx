"use client";

// The work queue on /resources (convex/workQueue.ts): each machine's room for
// a new session, and the sessions waiting for one. Presentational: the page
// hands it a WorkQueueView (hooks/useWorkQueue useWorkQueueView); with the
// work_queue feature off there is no view and nothing here draws.
//
//   all machines   "Waiting to start" and the queue: drag a row to reorder,
//                  hover it for Start now
//   one machine    one line saying how many wait, and a way to all machines
//
// Below either, "Waiting on <machine>": the typecheck asks each machine holds
// for a watcher slot, in the order it serves them (the asking session's rank,
// then arrival; cli checkCapacity listQueue).
import React from "react";
import Link from "next/link";
import { GripVertical, Hammer, Play } from "lucide-react";
import { ordinal, type Room } from "@codecast/shared/contracts";
import type { QueueJob, QueueMachine } from "@codecast/convex/convex/workQueue";
import { cn } from "../../lib/utils";
import type { WorkQueueRow, WorkQueueView } from "./types";
import { PriorityRankChip } from "../inbox/PriorityRankChip";
import { fmtAgo } from "./resourceModel";

const GB = 1024 ** 3;

function roomWords(room: Room): { word: string; tone: string; title: string } {
  if (room.state === "too_small") return { word: "too small", tone: "text-sol-text-dim", title: `Queued sessions wait for free memory only on machines with 20 GB or more; this machine has ${(room.total / GB).toFixed(0)} GB in all, so it never holds one back` };
  if (room.state === "full") return { word: room.free === null ? "full" : `full · ${(room.free / GB).toFixed(0)} GB free`, tone: "text-sol-yellow", title: "A queued session starts here once a quarter of its memory (at most 16 GB) is free, memory pressure is normal and no queued start went here in the last 2 minutes. A Mac's free figure is an estimate, so there pressure alone decides" };
  return { word: `room · ${(room.free / GB).toFixed(0)} GB free`, tone: "text-sol-green", title: "The next queued session this machine can run starts here" };
}

/**
 * A machine row's queue facts: how many sessions work there, and its room.
 * Its own columns from 900px; `compact`, the second line under the machine's
 * name below that (resources.css .res-room-sub).
 */
export function MachineRoom({ machine, compact = false }: { machine: QueueMachine | undefined; compact?: boolean }) {
  if (!machine) return compact ? null : <span className="res-room" />;
  const room = roomWords(machine.room);
  if (compact) {
    return (
      <span className="res-room-sub flex-wrap gap-x-2 pl-[1.375rem] text-meta tabular-nums">
        <span className="whitespace-nowrap text-sol-text-muted">{machine.working} working</span>
        <span className={cn("whitespace-nowrap", room.tone)} title={room.title}>{room.word}</span>
      </span>
    );
  }
  return (
    <span className="res-room items-center gap-3 whitespace-nowrap text-meta tabular-nums">
      <span className="w-[4.5rem] text-right text-sol-text-muted">{machine.working} working</span>
      <span className={cn("w-[8.5rem]", room.tone)} title={room.title}>{room.word}</span>
    </span>
  );
}

/** "starting on jb-m5-max", wrapping only between the words and the machine's name. */
function StartingOn({ name }: { name: string | null | undefined }) {
  return (
    <span className="text-right text-meta text-sol-text-muted">
      <span className="whitespace-nowrap">starting{name ? " on" : ""}</span>
      {name && <> <span className="whitespace-nowrap">{name}</span></>}
    </span>
  );
}

const waited = (at: number, now: number) => fmtAgo(at, now).replace(" ago", "");

/** The queue section; with `machineName` set, the one-machine summary instead, and only that machine's (`machineId`) waiting asks. */
export function WorkQueueSection({ view, now, machineName, machineId, onAll }: { view: WorkQueueView; now: number; machineName?: string; machineId?: string; onAll: () => void }) {
  const ref = React.useRef<HTMLElement>(null);
  // A card's "Queued · Nth" links here: bring the queue into view once it draws.
  React.useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#queue") ref.current?.scrollIntoView({ block: "start" });
  }, []);
  const waiting = view.rows.length;

  if (machineName !== undefined) {
    const here = machineId ? view.machines.get(machineId) : undefined;
    return (
      <section ref={ref} id="queue" className="border-b border-sol-border/30" aria-label="Queue">
        {waiting > 0 && (
          <button type="button" onClick={onAll} className="flex w-full items-baseline gap-2 px-4 py-2 text-left text-meta text-sol-text-muted hover:bg-sol-bg-highlight/40">
            <span className="shrink-0 font-semibold text-sol-text">{waiting} session{waiting === 1 ? "" : "s"} waiting to start</span>
            <span className="res-sm min-w-0 truncate">on whichever machine has room first</span>
            <span className="ml-auto shrink-0 whitespace-nowrap text-sol-cyan">All machines →</span>
          </button>
        )}
        <WaitingJobs machines={here ? [here] : []} now={now} />
      </section>
    );
  }
  return (
    <section ref={ref} id="queue" className="border-b border-sol-border/30" aria-label="Queue">
      <div className="flex items-baseline gap-2 px-4 pb-1 pt-3">
        <h2 className="text-[12px] font-semibold text-sol-text">Waiting to start</h2>
        {waiting > 0 && <span className="text-meta tabular-nums text-sol-text-muted">{waiting}</span>}
        {waiting > 0 && <span className="res-sm ml-auto text-meta text-sol-text-dim">Starts top first as a machine has room · drag to reorder</span>}
      </div>
      {waiting === 0 ? (
        <p className="px-4 pb-3 text-meta text-sol-text-muted">Nothing waiting. New sessions start as soon as they're asked for.</p>
      ) : (
        <QueueList view={view} now={now} />
      )}
      <WaitingJobs machines={[...view.machines.values()]} now={now} />
    </section>
  );
}

/** "Waiting on <machine>" for each machine holding typecheck asks, in the order it serves them; nothing when none does. */
export function WaitingJobs({ machines, now }: { machines: QueueMachine[]; now: number }) {
  const holding = machines.filter((m) => m.jobs.length > 0);
  if (holding.length === 0) return null;
  return (
    <>
      {holding.map((m) => (
        <div key={m.device_id} data-waiting-on={m.device_id} className="border-t border-sol-border/15">
          <div className="flex flex-wrap items-baseline gap-x-2 px-4 pb-1 pt-2.5">
            <h2 className="whitespace-nowrap text-[12px] font-semibold text-sol-text">Waiting on {m.name}</h2>
            <span className="text-meta tabular-nums text-sol-text-muted">{m.jobs.length}</span>
            <span className="whitespace-nowrap text-meta text-sol-text-dim">served in priority order</span>
          </div>
          <ol className="pb-1.5">
            {m.jobs.map((j, i) => <JobRow key={`${j.project}-${j.at}-${i}`} job={j} place={i + 1} now={now} />)}
          </ol>
        </div>
      ))}
    </>
  );
}

function JobRow({ job, place, now }: { job: QueueJob; place: number; now: number }) {
  const s = job.session;
  return (
    <li data-waiting-job={job.project} className="grid grid-cols-[1rem_1.75rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1.5">
      <Hammer className="size-3 text-sol-text-dim" aria-hidden />
      <span className="text-meta tabular-nums text-sol-text-muted">{ordinal(place)}</span>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="shrink-0 whitespace-nowrap text-[12px] text-sol-text">Typecheck · {job.project}</span>
        {s && (
          <Link href={`/conversation/${s.id}`} className="min-w-0 max-w-full truncate text-meta text-sol-text-muted hover:text-sol-text hover:underline">
            for {s.title || "Untitled session"}
          </Link>
        )}
        {s?.priority && s.priority.rank !== null
          ? <PriorityRankChip rank={{ rank: s.priority.rank, workspace: s.priority.workspace, shortId: s.priority.id, title: s.priority.title ?? "" }} />
          : <span className="whitespace-nowrap text-meta text-sol-text-dim">no priority</span>}
      </span>
      <span className="whitespace-nowrap text-meta tabular-nums text-sol-text-muted">waiting {waited(job.at, now)}</span>
    </li>
  );
}

type Started = { row: WorkQueueRow; on: string | null | undefined };

function QueueList({ view, now }: { view: WorkQueueView; now: number }) {
  const drag = React.useRef<string | null>(null);
  const [over, setOver] = React.useState<{ id: string; below: boolean } | null>(null);
  // Rows started from here, kept a moment after they leave the queue so the
  // press shows where each went ("starting on jb-m5-max").
  const [started, setStarted] = React.useState<Started[]>([]);
  React.useEffect(() => {
    if (started.length === 0) return;
    const t = setTimeout(() => setStarted([]), 30_000);
    return () => clearTimeout(t);
  }, [started]);
  const ids = view.rows.map((r) => r.id);
  const startedRows = started.filter((s) => !ids.includes(s.row.id));

  const startNow = (row: WorkQueueRow) => {
    setStarted((s) => [...s, { row, on: undefined }]);
    void view.onStartNow(row.id).then(
      (on) => setStarted((s) => s.map((x) => (x.row.id === row.id ? { ...x, on } : x))),
      () => setStarted((s) => s.filter((x) => x.row.id !== row.id)),
    );
  };
  const drop = (target: string) => {
    const from = drag.current;
    drag.current = null;
    setOver(null);
    if (!from || from === target) return;
    const a = ids.indexOf(from), b = ids.indexOf(target);
    if (a < 0 || b < 0) return;
    // Dragged down, it lands after the target; dragged up, before it.
    view.onMove(from, a < b ? ids[b + 1] ?? null : target);
  };

  return (
    <ol className="pb-1.5">
      {startedRows.map(({ row, on }) => (
        <li key={row.id} data-queue-started={row.id} className="res-q-row grid grid-cols-[1rem_1.75rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1.5 opacity-60">
          <span className="res-q-lead" />
          <span className="res-q-lead" />
          <RowBody row={row} />
          <span className="res-q-side"><StartingOn name={on} /></span>
        </li>
      ))}
      {view.rows.map((r, i) => r.starts_on ? (
        // The next drain starts it here (the server's preview): nothing to drag or press.
        <li key={r.id} data-queue-row={r.id} data-queue-starts-on={r.starts_on.device_id} className="res-q-row grid grid-cols-[1rem_1.75rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1.5 opacity-60">
          <span className="res-q-lead" />
          <span className="res-q-lead text-meta tabular-nums text-sol-text-muted">{ordinal(i + 1)}</span>
          <RowBody row={r} />
          <span className="res-q-side"><StartingOn name={r.starts_on.name} /></span>
        </li>
      ) : (
        <li
          key={r.id}
          data-queue-row={r.id}
          draggable
          onDragStart={(e) => { drag.current = r.id; e.dataTransfer.effectAllowed = "move"; }}
          onDragOver={(e) => {
            if (!drag.current) return;
            e.preventDefault();
            const below = ids.indexOf(drag.current) < i;
            setOver((o) => (o?.id === r.id && o.below === below ? o : { id: r.id, below }));
          }}
          onDragLeave={() => setOver((o) => (o?.id === r.id ? null : o))}
          onDrop={(e) => { e.preventDefault(); drop(r.id); }}
          onDragEnd={() => { drag.current = null; setOver(null); }}
          className={cn(
            "res-q-row group grid grid-cols-[1rem_1.75rem_minmax(0,1fr)_auto] items-center gap-x-2 px-3 py-1.5 hover:bg-sol-bg-highlight/40",
            over?.id === r.id && (over.below ? "shadow-[inset_0_-2px_0_var(--sol-cyan)]" : "shadow-[inset_0_2px_0_var(--sol-cyan)]"),
          )}
        >
          <GripVertical className="res-q-lead size-3.5 cursor-grab text-sol-text-dim opacity-0 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100" aria-hidden />
          <span className="res-q-lead text-meta tabular-nums text-sol-text-muted">{ordinal(i + 1)}</span>
          <RowBody row={r} />
          <span className="res-q-side flex items-center justify-end gap-3">
            <button
              type="button"
              data-start-now={r.id}
              onClick={() => startNow(r)}
              title="Start it now, whatever the machine's load"
              className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-sol-border/50 px-1.5 py-0.5 text-meta text-sol-text-muted opacity-0 hover:bg-sol-bg-highlight hover:text-sol-text focus-visible:opacity-100 group-hover:opacity-100 [@media(pointer:coarse)]:opacity-100"
            >
              <Play className="size-3" aria-hidden />Start now
            </button>
            <span className="whitespace-nowrap text-meta tabular-nums text-sol-text-muted">waiting {waited(r.queued_at, now)}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function projectName(path: string | null): string | null {
  return path ? path.replace(/\/+$/, "").split("/").pop() || path : null;
}

function RowBody({ row }: { row: WorkQueueRow }) {
  // Each part keeps to one line (a machine name breaks at its hyphens otherwise); the line wraps between them.
  const meta = [projectName(row.project_path), row.ownerName, row.pinned ? `${row.pinned.name} only` : null].filter((p): p is string => !!p);
  return (
    <span className="res-q-body min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="res-q-title min-w-0 truncate text-[12px] text-sol-text">{row.title || "Untitled"}</span>
      <span className="res-q-rest flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      {row.priority && row.priority.rank !== null
        ? <PriorityRankChip rank={{ rank: row.priority.rank, workspace: row.workspace, shortId: row.priority.id, title: row.priority.title ?? "" }} />
        : <span className="whitespace-nowrap text-meta text-sol-text-dim">no priority</span>}
      {meta.length > 0 && (
        <span className="min-w-0 text-meta text-sol-text-dim">
          {meta.map((p, i) => <React.Fragment key={i}>{i > 0 && " · "}<span className="whitespace-nowrap">{p}</span></React.Fragment>)}
        </span>
      )}
      </span>
    </span>
  );
}
