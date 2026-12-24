// Every ExitPlanMode a session makes is a version of one plan.
//
// The first save makes the plan and its doc; each later version replaces the
// doc's text through the same key (`source_file`, which docs.create upserts
// on), so the plan, its doc and its link to the session stay the ones that
// exist and nobody is told about a new plan. The server answers an update
// without a short id; the one from the first save is kept here.
//
// A transcript is read again after a restart, a lost cache, a remap or a
// compaction, and a resumed or forked session's transcript holds a copy of the
// history it came from. What is sent is decided by the tool call's own id
// (`toolu_...`), which every copy of the transcript keeps and every real
// version has to itself:
//  - an id this conversation already handled is skipped;
//  - an id another conversation handled is a copy of that one's history;
//  - of several new blocks in one read, only the newest is sent;
//  - a version equal to the one the server holds is not sent again.
// A save that fails is kept, tried again after a wait (a timer, because the
// session is idle after ExitPlanMode and no pass comes), and never holds the
// transcript back.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthExpiredError, PlanDocGoneError } from "../syncRefusals.js";
import { notePlanId, planAdoption, planIdOwner, planModePlanMap, planModeSynced, planModeVersions, savePlanModeCache, type PlanVersionState } from "./state.js";

export interface PlanSave {
  sessionId: string;
  planContent: string;
  projectPath?: string;
  sourceFile: string;
  docId?: string;
  onDoc: (docId: string) => void;
}

export interface PlanVersionDeps {
  save: (p: PlanSave) => Promise<unknown>;
  log: (message: string) => void;
  /** The conversation a session id belongs to. */
  conversationIdOf: (sessionId: string) => string | undefined;
  now?: () => number;
  /** Runs `fn` after `ms` and can be cancelled; the default is an unref'd timer. */
  schedule?: (fn: () => void, ms: number) => { cancel: () => void };
}

export interface PlanBlock {
  plan: string;
  occurrence: string;
  /** The tool call's id; a block without one is known by its occurrence. */
  toolUseId?: string;
}

/** Waits after a failed save; one failure more than there are waits and the version is given up (a newer one still goes). */
export const PLAN_RETRY_WAITS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
/** A refused token is the daemon's to fix; the version waits this long between looks and no try is counted. */
export const PLAN_AUTH_WAIT_MS = 120_000;
/** The timer never fires sooner than this after it was set. */
const MIN_TIMER_MS = 1_000;
/** A boot sweep saves at most this many plans; the rest wait for the next boot. */
export const BACKFILL_SAVE_LIMIT = 100;
/** What the server answers with, in a ConvexError's data, when no later try will change it. */
const REFUSED_FOR_GOOD = new Set(["FORBIDDEN", "NOT_FOUND", "INVALID_SCOPE"]);

/**
 * The doc is found by this key. It ends in a slash on purpose: docs.ts labels a
 * doc by the last part of its source_file and falls back to the doc type when
 * that part is empty, so a plan is not labelled with a conversation id. The
 * server also matches it as a substring in a search, which a person never types.
 */
export const planSourceFile = (conversationId: string): string => `exitplan/${conversationId}/`;

const hashOf = (plan: string): string => createHash("sha256").update(plan).digest("hex");

/** The plans an ExitPlanMode names, in transcript order. A tool call without plan text (the plan lives in a file) names none. */
export function planBlocksOf(planTools: ReadonlyArray<{ name: string; input: Record<string, any>; occurrence: string; toolUseId?: string }> | undefined): PlanBlock[] {
  const out: PlanBlock[] = [];
  for (const t of planTools ?? []) {
    if (t.name === "ExitPlanMode" && typeof t.input?.plan === "string" && t.input.plan.trim()) out.push({ plan: t.input.plan, occurrence: t.occurrence, toolUseId: t.toolUseId });
  }
  return out;
}

const tails = new Map<string, Promise<void>>();
/** One caller at a time per conversation: the ingest pass, the sweep and the timer must not interleave. */
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (tails.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(() => {}, () => {});
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

let timer: { cancel: () => void } | undefined;
/** One timer, set for the earliest wait among the saves that failed, and set again after a restart. */
export function armPlanRetry(deps: PlanVersionDeps): void {
  timer?.cancel();
  timer = undefined;
  let at = Infinity;
  for (const st of planModeVersions.values()) if (st.pending) at = Math.min(at, st.pending.notBefore);
  if (at === Infinity) return;
  const wait = Math.max(MIN_TIMER_MS, at - (deps.now ?? Date.now)());
  const fire = () => { timer = undefined; void retryPendingPlans(deps); };
  timer = (deps.schedule ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return { cancel: () => clearTimeout(t) }; }))(fire, wait);
}

/** Try again every save that failed and whose wait is over, and set the timer for the rest. */
export async function retryPendingPlans(deps: PlanVersionDeps): Promise<void> {
  for (const [conversationId, st] of [...planModeVersions]) {
    if (st.pending) await serial(conversationId, () => attempt(deps, conversationId, st)).catch(() => {});
  }
  armPlanRetry(deps);
}

async function attempt(deps: PlanVersionDeps, conversationId: string, st: PlanVersionState): Promise<void> {
  const p = st.pending;
  const now = (deps.now ?? Date.now)();
  if (!p || p.notBefore > now) return;
  let answer: unknown;
  try {
    answer = await deps.save({ sessionId: p.sessionId, planContent: p.plan, projectPath: p.projectPath, sourceFile: planSourceFile(conversationId), docId: st.docId, onDoc: (id) => { st.docId = id; } });
  } catch (err) {
    const data = (err as { data?: { code?: unknown; message?: unknown } } | null)?.data;
    const code = typeof data?.code === "string" ? data.code : "";
    const message = typeof data?.message === "string" ? data.message : err instanceof Error ? err.message : String(err);
    if (err instanceof PlanDocGoneError) {
      st.gone = true;
      st.pending = undefined;
      deps.log(`Plan doc of session ${p.sessionId.slice(0, 8)} was deleted or archived: nothing more is saved for it`);
    } else if (err instanceof AuthExpiredError) {
      p.notBefore = now + PLAN_AUTH_WAIT_MS;
    } else if (REFUSED_FOR_GOOD.has(code)) {
      st.pending = undefined;
      deps.log(`Plan for session ${p.sessionId.slice(0, 8)} not saved, refused (${code}): ${message}`);
    } else if (++p.attempts > PLAN_RETRY_WAITS_MS.length) {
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

/**
 * A plan an older CLI saved is known by its session id only, and a remapped or
 * forked session has another. Put each such plan on its conversation, as "leave
 * as is", before any transcript is read.
 */
export function adoptOlderPlans(conversationIdOf: (sessionId: string) => string | undefined): void {
  planAdoption.done = true;
  let changed = false;
  for (const sessionId of planModeSynced) {
    const conversationId = conversationIdOf(sessionId);
    if (!conversationId || planModeVersions.has(conversationId)) continue;
    planModeVersions.set(conversationId, { ids: [], older: true });
    changed = true;
  }
  if (changed) savePlanModeCache();
}

export interface PlanVersionsOpts {
  sessionId: string;
  conversationId: string;
  blocks: PlanBlock[];
  projectPath?: string;
}

/** Take what a pass saw of a session's plan, and send the newest version when the server does not hold it. Never throws. */
export function syncPlanVersions(deps: PlanVersionDeps, o: PlanVersionsOpts): Promise<void> {
  return serial(o.conversationId, async () => {
    if (!planAdoption.done) adoptOlderPlans(deps.conversationIdOf);
    let st = planModeVersions.get(o.conversationId);
    if (!st && !o.blocks.length) return;
    if (!st && planModeSynced.has(o.sessionId)) st = { ids: [], older: true };
    // A session id the plan was not made under (a remap) reads its plan's short id here, for the tasks it makes.
    if (st?.short && !planModePlanMap.has(o.sessionId)) planModePlanMap.set(o.sessionId, st.short);
    let candidate: PlanBlock | undefined;
    let touched = false;
    for (const b of o.blocks) {
      const id = b.toolUseId ?? b.occurrence;
      const owner = planIdOwner.get(id);
      if (owner && owner !== o.conversationId || st?.ids.includes(id)) continue;
      st ??= { ids: [] };
      planModeVersions.set(o.conversationId, st);
      notePlanId(o.conversationId, st, id);
      touched = true;
      candidate = b;
    }
    if (!st) return;
    if (candidate && !st.older && !st.gone) {
      // The newest version wins over one still waiting for a retry; equal to what the server holds, nothing is left to send.
      const hash = hashOf(candidate.plan);
      st.pending = hash === st.last ? undefined : { sessionId: o.sessionId, plan: candidate.plan, hash, projectPath: o.projectPath, attempts: 0, notBefore: 0 };
    }
    if (touched) savePlanModeCache();
    await attempt(deps, o.conversationId, st);
    armPlanRetry(deps);
  }).catch((err) => deps.log(`Plan versions failed for session ${o.sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`));
}

export interface PlanBackfillDeps extends PlanVersionDeps {
  /** Plans one sweep may save (BACKFILL_SAVE_LIMIT). */
  limit?: number;
  home: string;
  decodeProjectDirName: (dir: string) => string;
  extractCwd: (content: string) => string | undefined;
}

/**
 * Plans in transcripts the daemon did not see being written: the newest version
 * of each session whose conversation has no plan yet, and the ids of the plans
 * an older CLI saved, so a fork's copy of them is known.
 */
export async function backfillPlanVersions(deps: PlanBackfillDeps): Promise<void> {
  adoptOlderPlans(deps.conversationIdOf);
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
      const known = conversationId ? planModeVersions.get(conversationId) : undefined;
      const readIds = known?.older === true && !known.scanned;
      if (!conversationId || (known && !readIds)) continue;
      if (!readIds && saved >= (deps.limit ?? BACKFILL_SAVE_LIMIT)) { deps.log(`Plan backfill stopped at ${saved} plans; the rest wait for the next start`); return; }
      try {
        // Async read + a yield per file: this walks every transcript (gigabytes here) at boot.
        await new Promise((resolve) => setImmediate(resolve));
        const content = await fs.promises.readFile(path.join(dirPath, file), "utf-8");
        if (!content.includes("ExitPlanMode")) { if (known) { known.scanned = true; savePlanModeCache(); } continue; }
        const blocks: PlanBlock[] = [];
        for (const line of content.split("\n")) {
          if (!line.includes("ExitPlanMode")) continue;
          try {
            const entry = JSON.parse(line);
            const msg = entry.message || entry;
            for (const block of Array.isArray(msg.content) ? msg.content : []) {
              if (block.type === "tool_use" && block.name === "ExitPlanMode" && typeof block.input?.plan === "string" && block.input.plan.trim()) {
                blocks.push({ plan: block.input.plan, occurrence: `${sessionId}:${blocks.length}`, toolUseId: typeof block.id === "string" ? block.id : undefined });
              }
            }
          } catch { continue; }
        }
        if (readIds && known) {
          for (const b of blocks) if (b.toolUseId && !planIdOwner.has(b.toolUseId)) notePlanId(conversationId, known, b.toolUseId);
          known.scanned = true;
          savePlanModeCache();
          continue;
        }
        if (!blocks.length) continue;
        // Trust the transcript cwd over a slug that only resolves to $HOME (a stray $HOME-fallback dir); undefined when nothing resolves.
        const projectPath = decodedPath && decodedPath !== deps.home && fs.existsSync(decodedPath) ? decodedPath : (deps.extractCwd(content) || undefined);
        await syncPlanVersions(deps, { sessionId, conversationId, blocks, projectPath });
        if (planModeVersions.get(conversationId)?.last) saved++;
      } catch {
        // Skip individual failures silently
      }
    }
  }
  if (saved > 0) deps.log(`Backfilled ${saved} plan_mode plan(s) from JSONL history`);
}
