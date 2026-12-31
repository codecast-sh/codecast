/**
 * `cast queue`: every queue that decides when work starts on this machine,
 * what holds each one now and what waits for it. Typecheck watchers,
 * Interactive jobs and named slots (machineSlot.ts) are capped by this CLI (machineCaps.ts); subagent workers
 * by the server, per session and per machine (shared/contracts/subagentFleet.ts).
 */

import { memoryReport } from "./memoryReport.js";
import { listQueue } from "./check.js";
import { watcherStatus } from "./checkStatus.js";
import { fmtGb } from "./watcherMemory.js";
import { INTERACTIVE_JOB_SLOTS_DIR } from "./interactiveJob.js";
import { listFileSlots, type SlotEntry } from "./lockFile.js";
import { machineCap } from "./machineCaps.js";
import { listMachineSlots } from "./machineSlot.js";
import { readLocalConfig } from "./config/readLocalConfig.js";
import { normalizeSubagentCaps, ordinal, queueAhead, queuedLabel, type SlotRow } from "@codecast/shared/contracts";

/** A worker as the server reports it: the machine limit it counts against (its machine's own report, else the one
 *  it was spawned under) and, while it waits, the limit holding it. Both absent from an older server. */
type WorkerRow = SlotRow & { title: string | null; machine_limit?: number; held?: { full: "session" | "machine"; limit: number; running: number } | null };
/** A session waiting in the work queue for a machine with room (convex/workQueue.ts list). */
export type StartQueueRow = { id: string; short_id: string | null; title: string | null; place: number; rank: number | null; queued_at: number };

export type QueueReport = {
  memory?: ReturnType<typeof memoryReport>;
  check: { cap: number; memory?: { heldBytes: number; budgetBytes: number }; running: Array<{ project: string; root: string; pid: number; checking: boolean; errors?: number; holdBytes?: number }>; waiting: Array<{ project: string; root: string; pid: number; at: number }> };
  interactive_jobs: { cap: number; running: SlotEntry[]; waiting: SlotEntry[] };
  slots: Array<{ name: string; cap: number; running: SlotEntry[]; waiting: SlotEntry[] }>;
  /** machine_limit: this machine's subagents.per_machine from its config, which its daemon reports to the server. */
  workers: { device: string; machine_limit?: number; rows: Array<WorkerRow & { ahead: number | null }> } | { error: string };
  /** Only with the work_queue feature on; absent when it is off or the server could not say. */
  start_queue?: { rows: StartQueueRow[] };
};

export function localQueues(): Pick<QueueReport, "memory" | "check" | "interactive_jobs" | "slots"> {
  const jobs = listFileSlots(INTERACTIVE_JOB_SLOTS_DIR());
  const status = watcherStatus();
  return {
    memory: memoryReport(),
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
    const machine_limit = normalizeSubagentCaps(readLocalConfig()?.subagents).per_machine;
    return { device: deviceId(), machine_limit, rows: withQueuePositions(rows) };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

const ago = (at: number, now: number) => {
  const m = Math.max(0, Math.round((now - at) / 60_000));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? `${m % 60}m` : ""}`;
};

/** The limit holding a waiting worker, as the server judged it. */
export function heldBy(held: WorkerRow["held"]): string {
  if (!held) return "";
  return held.full === "session"
    ? `, held by its session's limit of ${held.limit} (${held.running} running)`
    : `, held by this machine's limit of ${held.limit} (${held.running} running)`;
}

export function renderQueueReport(r: QueueReport, now = Date.now()): string {
  const lines: string[] = [];
  const head = (name: string, running: number, cap: string, waiting: number) =>
    lines.push(`${name}  ${running}/${cap} running${waiting ? `, ${waiting} waiting` : ""}`);

  if (r.memory) {
    const { host, service, slice, oldSessions, serviceBudget } = r.memory;
    const usage = (group: typeof service) => `${fmtGb(group.anon)} anonymous, ${fmtGb(group.current)} including cache, ${group.max ? fmtGb(group.max) + " cap" : "uncapped"}`;
    lines.push(`Memory on ${host}`, `  Daemon service  ${usage(service)}`,
      `  Agent and CI slice  ${slice.max ? usage(slice) : "inactive"}`,
      `  Agent trees still in the service  ${oldSessions ?? "unknown"}`);
    if (serviceBudget) lines.push(`  Service budget after old sessions exit  ${fmtGb(serviceBudget)}`);
  }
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
    // The server's view of this machine's limit first (what it judges by), else this machine's own config.
    const cap = here.find((w) => w.machine_limit !== undefined)?.machine_limit ?? r.workers.machine_limit;
    head("Workers on this machine", here.filter((w) => w.slot === "running").length, cap === undefined ? "?" : cap === 0 ? "no limit" : String(cap), here.filter((w) => w.slot === "queued").length);
    for (const w of here.filter((w) => w.slot === "queued")) {
      lines.push(`  ${w.id.slice(0, 7)}  ${queuedLabel(w.ahead ?? 0)}, ${ago(w.at, now)}${heldBy(w.held)}  ${w.title ?? ""}`.trimEnd());
    }
    const elsewhere = r.workers.rows.length - here.length;
    if (elsewhere) lines.push(`  (${elsewhere} more on your other machines)`);
  }

  if (r.start_queue) {
    const rows = r.start_queue.rows;
    lines.push(`Waiting to start  ${rows.length ? `${rows.length} waiting for a machine with room` : "nothing waiting"}`);
    for (const s of rows) {
      lines.push(`  ${ordinal(s.place)}  ${(s.short_id ?? s.id.slice(0, 7))}  ${s.rank === null ? "no priority" : `rank ${s.rank}`}, waiting ${ago(s.queued_at, now)}  ${s.title ?? ""}`.trimEnd());
    }
  }

  lines.push(
    "",
    "Limits: cast config check.reserve_gb <n> · check.per_machine <n> · interactive_jobs.per_machine <n> · local_ci.per_machine <n> · worktree.per_machine <n> · materialize.per_machine <n> · change_checks.per_machine <n> · subagents.per_session <n> · subagents.per_machine <n>",
    "A waiting worker starts when one ends; cast kill <id> drops one from the queue.",
  );
  return lines.join("\n");
}

export async function runQueueCommand(opts: { json?: boolean }, read = { local: localQueues, workers: serverWorkers, startQueue: () => serverStartQueue() }): Promise<void> {
  const [workers, start_queue] = await Promise.all([read.workers(), read.startQueue()]);
  const report: QueueReport = { ...read.local(), workers, ...(start_queue ? { start_queue } : {}) };
  console.log(opts.json ? JSON.stringify(report, null, 2) : renderQueueReport(report));
}
