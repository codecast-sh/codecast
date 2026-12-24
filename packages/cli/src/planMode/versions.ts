// Every ExitPlanMode a session makes is a version of one plan.
//
// The first save makes the plan and its doc; each later version replaces the
// doc's text through the same key (`source_file`, which docs.create upserts
// on), so the plan, its doc and its link to the session stay the ones that
// exist and nobody is told about a new plan. The server answers an update
// without a short id; the one from the first save is kept here.
//
// A transcript is read again after a restart, a lost cache, a remap or a
// compaction, so what is sent is decided by what the conversation already
// sent (state.ts), never by what a pass happens to see:
//  - a block already handled (its occurrence) is skipped;
//  - of several new blocks in one read, only the newest is sent;
//  - a version equal to the one the server holds is not sent again;
//  - a version another conversation already saved is a fork's copy of its
//    history, not this conversation's plan.
// A save that fails is kept and tried again with a growing wait, and never
// holds the transcript back.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthExpiredError } from "../syncRefusals.js";
import { planModePlanMap, planModeSynced, planModeVersions, savePlanModeCache, type PendingPlan, type PlanVersionState } from "./state.js";

export interface PlanSave {
  sessionId: string;
  planContent: string;
  projectPath?: string;
  sourceFile: string;
}

export interface PlanVersionDeps {
  save: (p: PlanSave) => Promise<unknown>;
  log: (message: string) => void;
  now?: () => number;
}

export interface PlanBlock {
  plan: string;
  occurrence: string;
}

/** Waits after a failed save; one failure more than there are waits and the version is given up (a newer one still goes). */
export const PLAN_RETRY_WAITS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
const KEEP_HASHES = 40;
const KEEP_OCCURRENCES = 200;
/** A boot sweep saves at most this many plans; the rest wait for the next boot. */
export const BACKFILL_SAVE_LIMIT = 100;

/** The key the server finds a conversation's plan doc by. A conversation outlives a session id remap. */
export const planSourceFile = (conversationId: string): string => `plan-mode/${conversationId}.md`;

const hashOf = (plan: string): string => createHash("sha256").update(plan).digest("hex");

/** The plans an ExitPlanMode names, in transcript order. A tool call without plan text (the plan lives in a file) names none. */
export function planBlocksOf(planTools: ReadonlyArray<{ name: string; input: Record<string, any>; occurrence: string }> | undefined): PlanBlock[] {
  const out: PlanBlock[] = [];
  for (const t of planTools ?? []) {
    if (t.name === "ExitPlanMode" && typeof t.input?.plan === "string" && t.input.plan.trim()) out.push({ plan: t.input.plan, occurrence: t.occurrence });
  }
  return out;
}

function claimedByOther(conversationId: string, hash: string): boolean {
  for (const [id, st] of planModeVersions) if (id !== conversationId && st.hashes.includes(hash)) return true;
  return false;
}

const tails = new Map<string, Promise<void>>();
/** One caller at a time per conversation: the ingest pass and the boot sweep must not interleave. */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(() => {}, () => {});
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

async function attempt(deps: PlanVersionDeps, conversationId: string, st: PlanVersionState): Promise<void> {
  const p: PendingPlan | undefined = st.pending;
  const now = (deps.now ?? Date.now)();
  if (!p || p.notBefore > now) return;
  let answer: unknown;
  try {
    answer = await deps.save({ sessionId: p.sessionId, planContent: p.plan, projectPath: p.projectPath, sourceFile: planSourceFile(conversationId) });
  } catch (err) {
    // A refused token is the daemon's to handle; the version waits and no try is counted.
    if (err instanceof AuthExpiredError) return;
    p.attempts++;
    const message = err instanceof Error ? err.message : String(err);
    if (p.attempts > PLAN_RETRY_WAITS_MS.length) {
      st.pending = undefined;
      deps.log(`Gave up saving plan_mode plan for session ${p.sessionId.slice(0, 8)} after ${p.attempts} tries: ${message}`);
    } else {
      p.notBefore = now + PLAN_RETRY_WAITS_MS[p.attempts - 1];
      deps.log(`Failed to sync plan_mode (try ${p.attempts}): ${message}`);
    }
    savePlanModeCache();
    return;
  }
  const short = typeof answer === "string" && answer ? answer : undefined;
  if (short) st.short = short;
  st.last = p.hash;
  st.pending = undefined;
  planModeSynced.add(p.sessionId);
  if (st.short) planModePlanMap.set(p.sessionId, st.short);
  savePlanModeCache();
  deps.log(`Synced plan_mode plan ${st.short ?? "(update)"} for session ${p.sessionId.slice(0, 8)} (${p.plan.length} chars)`);
}

export interface PlanVersionsOpts {
  sessionId: string;
  conversationId: string;
  blocks: PlanBlock[];
  projectPath?: string;
  /** The blocks come from a file read without their ids (the boot sweep): their occurrences are not kept. */
  replay?: boolean;
}

/** Take what a pass saw of a session's plan, and send the newest version when the server does not hold it. Never throws. */
export function syncPlanVersions(deps: PlanVersionDeps, o: PlanVersionsOpts): Promise<void> {
  return serial(o.conversationId, async () => {
    let st = planModeVersions.get(o.conversationId);
    // A plan an older CLI saved has no key the server could update: it stays as it is.
    if (!st && (!o.blocks.length || planModeSynced.has(o.sessionId))) return;
    // A session id the plan was not made under (a remap) reads its plan's short id here, for the tasks it makes.
    if (st?.short && !planModePlanMap.has(o.sessionId)) planModePlanMap.set(o.sessionId, st.short);
    const now = (deps.now ?? Date.now)();
    let candidate: { plan: string; hash: string } | undefined;
    let touched = false;
    const known = new Set(st?.occ);
    // What the conversation met before this read: a version in it that is not the newest is an older one coming round again.
    const before = new Set(st?.hashes);
    for (const b of o.blocks) {
      if (!o.replay && known.has(b.occurrence)) continue;
      touched = true;
      if (!st) { st = { hashes: [], occ: [] }; planModeVersions.set(o.conversationId, st); }
      if (o.replay) st.occUnknown = true;
      else { st.occ.push(b.occurrence); known.add(b.occurrence); }
      const hash = hashOf(b.plan);
      const inherited = claimedByOther(o.conversationId, hash);
      const older = st.occUnknown === true && hash !== st.last && before.has(hash);
      st.hashes = [...st.hashes.filter((h) => h !== hash), hash];
      if (!inherited && !older) candidate = { plan: b.plan, hash };
    }
    if (!st) return;
    st.hashes = st.hashes.slice(-KEEP_HASHES);
    st.occ = st.occ.slice(-KEEP_OCCURRENCES);
    if (candidate) {
      // The newest version wins over one still waiting for a retry; equal to what the server holds, nothing is left to send.
      st.pending = candidate.hash === st.last ? undefined : { sessionId: o.sessionId, plan: candidate.plan, hash: candidate.hash, projectPath: o.projectPath, attempts: 0, notBefore: 0 };
    }
    if (touched) savePlanModeCache();
    await attempt(deps, o.conversationId, st);
  }).catch((err) => deps.log(`Plan versions failed for session ${o.sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`));
}

/** Try again every save that failed and whose wait is over. */
export async function retryPendingPlans(deps: PlanVersionDeps): Promise<void> {
  for (const [conversationId, st] of [...planModeVersions]) {
    if (!st.pending) continue;
    await serial(conversationId, () => attempt(deps, conversationId, st)).catch(() => {});
  }
}

export interface PlanBackfillDeps extends PlanVersionDeps {
  /** Plans one sweep may save (BACKFILL_SAVE_LIMIT). */
  limit?: number;
  home: string;
  conversationIdOf: (sessionId: string) => string | undefined;
  decodeProjectDirName: (dir: string) => string;
  extractCwd: (content: string) => string | undefined;
}

/** Plans in transcripts the daemon did not see being written: the newest version of each session that has no plan yet. */
export async function backfillPlanVersions(deps: PlanBackfillDeps): Promise<void> {
  await retryPendingPlans(deps);
  const projects = path.join(deps.home, ".claude", "projects");
  if (!fs.existsSync(projects)) return;
  let saved = 0;
  for (const dir of fs.readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name)) {
    const dirPath = path.join(projects, dir);
    let files: { file: string; born: number; at: number }[];
    try {
      files = await Promise.all(fs.readdirSync(dirPath).filter((f) => f.endsWith(".jsonl") && !f.includes("sessions-index")).map(async (file) => {
        const s = await fs.promises.stat(path.join(dirPath, file)).catch(() => null);
        return { file, born: s?.birthtimeMs ?? 0, at: s?.mtimeMs ?? 0 };
      }));
    } catch { continue; }
    // Oldest first (created, then written): a fork's file holds copies of its parent's plans, and the parent has to claim them first.
    files.sort((a, b) => a.born - b.born || a.at - b.at);
    const decodedPath = deps.decodeProjectDirName(dir);
    for (const { file } of files) {
      const sessionId = file.replace(".jsonl", "");
      const conversationId = deps.conversationIdOf(sessionId);
      if (!conversationId || planModeSynced.has(sessionId) || planModeVersions.has(conversationId)) continue;
      if (saved >= (deps.limit ?? BACKFILL_SAVE_LIMIT)) { deps.log(`Plan backfill stopped at ${saved} plans; the rest wait for the next start`); return; }
      try {
        // Async read + a yield per file: this walks every transcript (gigabytes here) at boot.
        await new Promise((resolve) => setImmediate(resolve));
        const content = await fs.promises.readFile(path.join(dirPath, file), "utf-8");
        if (!content.includes("ExitPlanMode")) continue;
        const blocks: PlanBlock[] = [];
        for (const line of content.split("\n")) {
          if (!line.includes("ExitPlanMode")) continue;
          try {
            const entry = JSON.parse(line);
            const msg = entry.message || entry;
            for (const block of Array.isArray(msg.content) ? msg.content : []) {
              if (block.type === "tool_use" && block.name === "ExitPlanMode" && typeof block.input?.plan === "string" && block.input.plan.trim()) blocks.push({ plan: block.input.plan, occurrence: `backfill:${blocks.length}` });
            }
          } catch { continue; }
        }
        if (!blocks.length) continue;
        // Trust the transcript cwd over a slug that only resolves to $HOME (a stray $HOME-fallback dir); undefined when nothing resolves.
        const projectPath = decodedPath && decodedPath !== deps.home && fs.existsSync(decodedPath) ? decodedPath : (deps.extractCwd(content) || undefined);
        await syncPlanVersions(deps, { sessionId, conversationId, blocks, projectPath, replay: true });
        if (planModeVersions.get(conversationId)?.last) saved++;
      } catch {
        // Skip individual failures silently
      }
    }
  }
  if (saved > 0) deps.log(`Backfilled ${saved} plan_mode plan(s) from JSONL history`);
}
