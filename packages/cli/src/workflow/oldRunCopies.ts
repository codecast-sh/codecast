/** Recover the proof for a run that predates markers. Only tryLaterCopy may remove anything. */
import * as fs from "node:fs";
import * as path from "node:path";
import { worktreeOfPath } from "@codecast/shared/contracts";
import { codecastPath, homeDir } from "../codecastDir.js";
import { namesPath } from "../hostDiskSweep.js";
import { enumerateLocalRootsAsync } from "../projectRoots.js";
import { readState } from "../workspace/contract.js";
import { folderId } from "../workspace/madeTree.js";
import { type CopyMarker, RUN_COPIES, SETUP_LOG } from "../workspace/ownCopy.js";
import { whileWorkspaceIdle, workspaceOperationFile } from "../workspace/portReservations.js";
import { heldBesidesHost } from "../workspace/treePolicy.js";
import { liveRunIdsOf, readLiveRunsOnDevice } from "./liveRuns.js";
import type { RunCall } from "./runChange.js";
import { BACKLOG_SPACING, type CopyAbout, heldRunCopyHost, noteFile, queueOldCopy } from "./runCopyLater.js";
import { runCheckpointsOf, treesOfRun } from "./runDirs.js";
import { claimRun, liveRunnerPid } from "./runResume.js";

const ROLLOUT = Date.parse("2026-12-30T18:00:00Z");
type Candidate = { run: string; under: string; name: string; about: CopyAbout };
type Options = {
  roots?: string[];
  machine?: () => string | null;
  live?: Set<string>;
  busy?: (tree: string) => boolean;
  dryRun?: boolean;
  rollout?: number;
  report?: (tree: string, reason: string) => void;
};

// Keep just the names and owners. Checkpoints can hold an entire run's output.
export function indexCopies(root: string) {
  const owners = new Map<string, Set<string>>();
  const candidates: Candidate[] = [];
  for (const { dir, runId: run, context } of runCheckpointsOf(root, undefined, true)) {
    for (const name of treesOfRun(root, dir, context)) {
      if (!owners.has(name)) owners.set(name, new Set());
      owners.get(name)!.add(run);
    }
    const name = context.worktree;
    if (typeof name !== "string" || !name || path.basename(name) !== name || name === "." || name === "..") continue;
    if (!/^[\w-]+$/.test(run) || (context.run_id && context.run_id !== run)) continue;
    const taskId = typeof context.task_id === "string" ? context.task_id : undefined;
    const changeId = typeof context.change_id === "string" ? context.change_id : undefined;
    // A run started inside a linked checkout acquires its copy under that checkout.
    const project = context.project_path;
    if (project && (typeof project !== "string" || (project !== root && !project.startsWith(root + "/")))) continue;
    const under = typeof project === "string" ? worktreeOfPath(project)?.path ?? root : root;
    candidates.push({ run, under, name, about: { taskId, changeId } });
  }
  return { owners, candidates };
}

function firstSetup(tree: string, born: number): string {
  const dir = path.join(tree, ".codecast/logs");
  if (!fs.existsSync(dir) || fs.realpathSync(dir) !== dir) throw new Error("missing setup log");
  const name = fs.readdirSync(dir).filter(n => n.startsWith("setup-") && n.endsWith(".log")).sort()[0];
  const stamp = name && SETUP_LOG.exec(name);
  if (!stamp) throw new Error("missing setup log");
  const start = Date.parse(`${stamp[1]}:${stamp[2]}:${stamp[3]}.${stamp[4]}Z`);
  const file = path.join(dir, name);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || !(start > born)) throw new Error("setup did not start after birth");
  // An install log can be large. Only its header and trailer are proof.
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(512);
    const tail = Buffer.alloc(64);
    fs.readSync(fd, head, 0, head.length, 0);
    const size = fs.readSync(fd, tail, 0, tail.length, Math.max(0, stat.size - tail.length));
    const header = /^=== workspace setup @ (\S+) ===\n/.exec(head.toString());
    const at = Date.parse(header?.[1] ?? "");
    if (!head.toString().startsWith(`=== workspace setup @ ${header?.[1]} ===\ncwd: ${tree}\n`)) throw new Error("setup path mismatch");
    if (!(at >= start && stat.mtimeMs >= at && stat.mtimeMs <= Date.now())) throw new Error("invalid setup times");
    if (!tail.toString("utf8", 0, size).endsWith("\n=== setup complete ===\n")) throw new Error("first setup incomplete");
    return stat.mtime.toISOString();
  } finally {
    fs.closeSync(fd);
  }
}

/** How long after a copy's setup the station it was made for may start: a runner makes the copy and goes straight on. */
const TO_STATION = 5 * 60_000;
type Row = { created_at: number; node_statuses?: Array<{ started_at?: number }> };
/**
 * A runner makes its copy right before a station starts, its first one or one that finds the copy gone. So a station
 * of this run that started just after the setup shows who the copy was made for. One made under the same name after the
 * run was over, by hand or by other work, has no such station.
 */
const madeForStation = (row: Row, setupEnd: number) =>
  (row.node_statuses ?? []).some(({ started_at: at }) => at !== undefined && at >= setupEnd && at - setupEnd <= TO_STATION);

function oldMarker(repo: string, root: string, name: string, run: string, row: Row, owners: Set<string>, rollout = ROLLOUT): CopyMarker {
  const created = row.created_at;
  const tree = path.join(root, ".codecast/worktrees", name);
  if (!owners.has(run)) throw new Error("checkpoint does not name tree");
  if (owners.size !== 1) throw new Error("another checkpoint names tree");
  const state = readState(root, name);
  if (state?.path !== tree || fs.realpathSync(tree) !== tree) throw new Error("workspace path mismatch");
  if (state.sessions !== undefined && (!Array.isArray(state.sessions) || state.sessions.length)) throw new Error("workspace sessions");
  const id = folderId(tree);
  const born = fs.lstatSync(tree).birthtimeMs;
  if (!Number.isFinite(created) || !(created > 0 && born > created)) throw new Error("birth not after run creation");
  if (born >= rollout) throw new Error("after marker rollout");
  const at = firstSetup(tree, born);
  if (!madeForStation(row, Date.parse(at))) throw new Error("no station of the run started right after its setup");
  return { run, tree, repo, id, at };
}

async function processes() {
  const { readProcessCwds, readProcessArgs } = await import("../land/scan.js");
  const dirs = await readProcessCwds();
  const args = await readProcessArgs();
  if (!dirs || !args) throw new Error("could not read processes");
  return (tree: string) => dirs.some(p => p === tree || p.startsWith(tree + "/")) || args.some(cmd => namesPath(cmd, tree));
}

export async function findOldCopies(call: RunCall, opts: Options = {}) {
  const counts: Record<string, number> = {};
  const count = (tree: string, reason: string) => {
    counts[reason] = (counts[reason] ?? 0) + 1;
    opts.report?.(tree, reason);
  };
  if (!await heldRunCopyHost(opts.machine)) return counts;
  const live = opts.live ?? liveRunIdsOf(await readLiveRunsOnDevice());
  if (!live) throw new Error("could not list live runs");
  const busy = opts.busy ?? await processes();
  let next = Date.now();
  const roots = opts.roots ?? await enumerateLocalRootsAsync(homeDir());
  for (const root of new Set(roots)) {
    const repo = path.join(root, ".git");
    if (!fs.existsSync(path.join(repo, "cast-line"))) continue;
    let index;
    try { index = indexCopies(root); } catch { count(root, "unreadable checkpoints"); continue; }
    for (const { run, under, name, about } of index.candidates) {
      const tree = path.join(under, ".codecast/worktrees", name);
      const record = path.join(repo, RUN_COPIES, run + ".json");
      if (!fs.existsSync(tree) || fs.existsSync(noteFile(run)) || heldBesidesHost(tree)) continue;
      try {
        if (fs.realpathSync(tree) !== tree) throw new Error("workspace path mismatch");
        const id = folderId(tree);
        const receipt = codecastPath("old-run-copies", id);
        if (fs.existsSync(receipt)) continue;
        const owners = index.owners.get(name)!;
        if ([...owners].some(r => live.has(r) || liveRunnerPid(r)) || busy(tree) || fs.existsSync(workspaceOperationFile(under, name))) { count(tree, "in use"); continue; }
        const marked = fs.existsSync(record);
        if (!marked && owners.size !== 1) { count(tree, "another checkpoint names tree"); continue; }
        if (!marked && fs.lstatSync(tree).birthtimeMs >= (opts.rollout ?? ROLLOUT)) { count(tree, "after marker rollout"); continue; }
        const row = (await call("/cli/workflow-runs/list", { run_id: run, limit: 1, slim: true }))?.runs?.[0];
        if (row?._id !== run || !["completed", "failed"].includes(row.status)) { count(tree, "run not ended"); continue; }
        const inspect = () => {
          const marker: CopyMarker = marked ? JSON.parse(fs.readFileSync(record, "utf8")) : oldMarker(repo, under, name, run, row, owners, opts.rollout);
          if (marker.run !== run || marker.tree !== tree || marker.repo !== repo || marker.id !== id || folderId(tree) !== id || !Number.isFinite(Date.parse(marker.at))) throw new Error("marker mismatch");
          return marker;
        };
        inspect();
        if (opts.dryRun) { count(tree, marked ? "existing marker" : "new marker"); continue; }
        const claim = claimRun(run);
        if ("heldBy" in claim) continue;
        try {
          await whileWorkspaceIdle(under, name, () => {
            if (fs.existsSync(noteFile(run)) || fs.existsSync(receipt) || heldBesidesHost(tree)) return;
            const marker = inspect();
            if (!marked) {
              fs.mkdirSync(path.dirname(record), { recursive: true });
              fs.writeFileSync(record, JSON.stringify(marker), { flag: "wx", mode: 0o600 });
            }
            const now = Date.now();
            next = Math.max(next, now);
            queueOldCopy(marker, about, now, next);
            next += BACKLOG_SPACING;
            fs.mkdirSync(path.dirname(receipt), { recursive: true, mode: 0o700 });
            fs.writeFileSync(receipt, run, { flag: "wx", mode: 0o600 });
            count(tree, marked ? "existing marker" : "new marker");
          });
        } finally { claim.release(); }
      } catch (err) { count(tree, err instanceof Error ? err.message : "unreadable copy"); }
    }
  }
  return counts;
}
