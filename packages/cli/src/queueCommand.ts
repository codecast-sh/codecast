/**
 * `cast queue`: every queue that decides when work starts on this machine,
 * what holds each one now and what waits for it. Typecheck watchers,
 * Interactive jobs and named slots (machineSlot.ts) are capped by this CLI (machineCaps.ts); subagent workers
 * by the server, per session and per machine (shared/contracts/subagentFleet.ts).
 */

import { listQueue } from "./check.js";
import { watcherStatus } from "./checkStatus.js";
import { fmtGb } from "./watcherMemory.js";
import { INTERACTIVE_JOB_SLOTS_DIR } from "./interactiveJob.js";
import { listFileSlots, type SlotEntry } from "./lockFile.js";
import { machineCap } from "./machineCaps.js";
import { listMachineSlots } from "./machineSlot.js";
import { ordinal, queueAhead, queuedLabel, waitWords, type QueueWait, type SlotRow } from "@codecast/shared/contracts";

type WorkerRow = SlotRow & { title: string | null };
/** A session waiting in the work queue for a machine with room (convex/workQueue.ts list). */
export type StartQueueRow = {
  id: string; short_id: string | null; title: string | null; place: number; rank: number | null; queued_at: number;
  /** Why it waits; absent from an older server. */
  waiting?: (QueueWait & { name: string }) | null;
};

export type QueueReport = {
  check: { cap: number; memory?: { heldBytes: number; budgetBytes: number }; running: Array<{ project: string; root: string; pid: number; checking: boolean; errors?: number; holdBytes?: number }>; waiting: Array<{ project: string; root: string; pid: number; at: number }> };
  interactive_jobs: { cap: number; running: SlotEntry[]; waiting: SlotEntry[] };
  slots: Array<{ name: string; cap: number; running: SlotEntry[]; waiting: SlotEntry[] }>;
  workers: { device: string; rows: Array<WorkerRow & { ahead: number | null }> } | { error: string };
  /** Only with the work_queue feature on; absent when it is off or the server could not say. */
  start_queue?: { rows: StartQueueRow[] };
};

export function localQueues(): Pick<QueueReport, "check" | "interactive_jobs" | "slots"> {
  const jobs = listFileSlots(INTERACTIVE_JOB_SLOTS_DIR());
  const status = watcherStatus();
  return {
    check: {
      cap: status.maxWatchers,
      memory: { heldBytes: status.heldBytes, budgetBytes: status.budgetBytes },
      running: status.watchers.map((w) => ({ project: w.project, root: w.root, pid: w.pid, checking: w.checking, errors: w.errors, holdBytes: w.holdBytes })),
      waiting: listQueue().map((t) => ({ project: t.project, root: t.root, pid: t.pid, at: t.at })),
    },
    interactive_jobs: { cap: machineCap("interactive_jobs"), running: jobs.holding, waiting: jobs.waiting },
    slots: listMachineSlots(),
  };
}

export function withQueuePositions(rows: WorkerRow[]): Array<WorkerRow & { ahead: number | null }> {
  return rows.map((r) => ({ ...r, ahead: r.slot === "queued" ? queueAhead(r.id, rows) : null }));
}

type StartQueueList = { on?: boolean; rows: StartQueueRow[] };

async function listStartQueue(): Promise<StartQueueList> {
  const { convexClient } = await import("./remote/convexClient.js");
  const cc = await convexClient({ timeoutMs: 10_000 });
  return (await cc.client.query(cc.api.workQueue.list, { api_token: cc.token })) as StartQueueList;
}

/** The start queue, only when the work_queue feature is on; off, an older server or a failed read leaves the section out. */
export async function serverStartQueue(list: () => Promise<StartQueueList> = listStartQueue): Promise<QueueReport["start_queue"]> {
  try {
    const res = await list();
    return res.on === true ? { rows: res.rows } : undefined;
  } catch {
    return undefined;
  }
}

async function serverWorkers(): Promise<QueueReport["workers"]> {
  try {
    const [{ convexClient }, { deviceId }] = await Promise.all([import("./remote/convexClient.js"), import("./remote/device.js")]);
    const cc = await convexClient({ timeoutMs: 10_000 });
    const rows = (await cc.client.query(cc.api.subagentFleet.queueStatus, { api_token: cc.token })) as WorkerRow[];
    return { device: deviceId(), rows: withQueuePositions(rows) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

const ago = (at: number, now: number) => {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`;
};

export function renderQueueReport(r: QueueReport, now = Date.now()): string {
  const lines: string[] = [];
  const head = (name: string, running: number, cap: string, waiting: number) =>
    lines.push(`${name}  ${running}/${cap} running${waiting ? `, ${waiting} waiting` : ""}`);

  head("Typecheck watchers", r.check.running.length, String(r.check.cap), r.check.waiting.length);
  if (r.check.memory) lines[lines.length - 1] += `; ${fmtGb(r.check.memory.heldBytes)} of ${fmtGb(r.check.memory.budgetBytes)} memory reserved`;
  for (const w of r.check.running) lines.push(`  ${w.project} @ ${w.root}  pid ${w.pid}  ${w.checking ? "checking" : `${w.errors ?? "?"} errors`}${w.holdBytes ? `  ${fmtGb(w.holdBytes)}` : ""}`);
  for (const w of r.check.waiting) lines.push(`  waiting ${ago(w.at, now)}: ${w.project} @ ${w.root}  pid ${w.pid}`);

  head("Interactive jobs", r.interactive_jobs.running.length, String(r.interactive_jobs.cap), r.interactive_jobs.waiting.length);
  for (const j of r.interactive_jobs.running) lines.push(`  ${ago(j.at, now)}  pid ${j.pid}  ${j.what ?? ""}`.trimEnd());
  for (const j of r.interactive_jobs.waiting) lines.push(`  waiting ${ago(j.at, now)}: pid ${j.pid}  ${j.what ?? ""}`.trimEnd());

  for (const s of r.slots) {
    head(`Slot ${s.name}`, s.running.length, String(s.cap), s.waiting.length);
    for (const j of s.running) lines.push(`  ${ago(j.at, now)}  pid ${j.pid}  ${j.what ?? ""}`.trimEnd());
    for (const j of s.waiting) lines.push(`  waiting ${ago(j.at, now)}: pid ${j.pid}  ${j.what ?? ""}`.trimEnd());
  }

  if ("error" in r.workers) {
    lines.push(`Workers  unavailable: ${r.workers.error}`);
  } else {
    const device = r.workers.device;
    const here = r.workers.rows.filter((w) => w.device === device);
    const cap = here[0]?.caps.per_machine ?? r.workers.rows[0]?.caps.per_machine;
    head("Workers on this machine", here.filter((w) => w.slot === "running").length, cap === undefined ? "?" : cap === 0 ? "no limit" : String(cap), here.filter((w) => w.slot === "queued").length);
    for (const w of here.filter((w) => w.slot === "queued")) {
      lines.push(`  ${w.id.slice(0, 7)}  ${queuedLabel(w.ahead ?? 0)}, ${ago(w.at, now)}  ${w.title ?? ""}`.trimEnd());
    }
    const elsewhere = r.workers.rows.length - here.length;
    if (elsewhere) lines.push(`  (${elsewhere} more on your other machines)`);
  }

  if (r.start_queue) {
    const rows = r.start_queue.rows;
    lines.push(`Waiting to start  ${rows.length ? `${rows.length} waiting for a machine with room` : "nothing waiting"}`);
    for (const s of rows) {
      lines.push(`  ${ordinal(s.place)}  ${(s.short_id ?? s.id.slice(0, 7))}  ${s.rank === null ? "no priority" : `rank ${s.rank}`}, waiting ${ago(s.queued_at, now)}  ${s.title ?? ""}`.trimEnd());
      if (s.waiting) lines.push(`       waiting because ${waitWords(s.waiting, s.waiting.name)}`);
    }
  }

  lines.push(
    "",
    "Limits: cast config check.reserve_gb <n> · check.per_machine <n> · interactive_jobs.per_machine <n> · local_ci.per_machine <n> · worktree.per_machine <n> · subagents.per_session <n> · subagents.per_machine <n>",
    "A waiting worker starts when one ends; cast kill <id> drops one from the queue.",
  );
  return lines.join("\n");
}

export async function runQueueCommand(opts: { json?: boolean }, read = { local: localQueues, workers: serverWorkers, startQueue: () => serverStartQueue() }): Promise<void> {
  const [workers, start_queue] = await Promise.all([read.workers(), read.startQueue()]);
  const report: QueueReport = { ...read.local(), workers, ...(start_queue ? { start_queue } : {}) };
  console.log(opts.json ? JSON.stringify(report, null, 2) : renderQueueReport(report));
}
