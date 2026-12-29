// Every ExitPlanMode a session makes is a version of one plan.
//
// The first save makes the plan and its doc; each later version replaces the
// doc's text through the same key (`source_file`, which docs.create upserts
// on), so the plan, its doc and its link to the session stay the ones that
// exist and nobody is told about a new plan. The server answers an update
// without a short id; the one from the first save is kept here.
//
// The server decides, this machine's cache only saves requests. Each version
// goes with its tool call's id (`toolu_...`, the same in every copy of a
// transcript) and the time of the call from the transcript. The server keeps
// every version as a row of its own and never changes one; an id it holds for
// this person does nothing, from whichever session or machine it comes; the
// doc shows the newest call, so a late older version is stored and never shown
// over a newer one; text a person typed is kept before a version replaces it;
// and a plan whose doc was deleted or archived stays that way. So a lost or
// stale cache, a second daemon and a fork's copy of its parent's history do no
// harm. What this machine skips:
//  - an id this conversation already handled is skipped;
//  - an id another conversation handled on this machine is a copy of its history;
//  - of several new blocks in one read, only the newest is sent, and none that
//    a newer block already handled makes older.
// A live save that fails is kept, tried again after a wait (a timer, because
// the session is idle after ExitPlanMode and no pass comes), and never holds
// the transcript back. When the last wait is spent, or when it was the boot
// sweep that failed, the conversation is flagged `unsaved` instead, with no
// plan text: the next start's sweep reads the transcript again.

import * as fs from "node:fs";
import * as path from "node:path";
import { redactSecrets } from "../redact.js";
import { AuthExpiredError, PlanDocGoneError } from "../syncRefusals.js";
import { notePlanId, planAdoption, planIdOwner, planModePlanMap, planModeSynced, planModeVersions, savePlanModeCache, type PlanVersionState } from "./state.js";

export interface PlanSave {
  sessionId: string;
  planContent: string;
  projectPath?: string;
  /** The ExitPlanMode tool call and the time it was made (ms): what lets the server keep each version once and show the newest. */
  toolUseId?: string;
  calledAt?: number;
  /** The key the doc is found by again: a save under the same key replaces its text and answers without a plan short id. */
  sourceFile: string;
  /** The doc an earlier save made: when it is gone or archived, nothing is saved and PlanDocGoneError says so. */
  docId?: string;
  /** Told the id of the doc the save wrote. */
  onDoc: (docId: string) => void;
}
/** What SyncService.syncPlanFromPlanMode takes: a save without a key makes a doc of its own. */
export type PlanSaveRequest = Pick<PlanSave, "sessionId" | "planContent"> & Partial<PlanSave>;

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
  /** When the call was made (ms), from the transcript. */
  at?: number;
}

/** What docs:create is asked for a plan (without the token). A save under a key always names its tool call and time (0 when the transcript gives none): a server that keeps versions reads them, and an older one refuses the call instead of writing over the doc. */
export function planCreateArgs(p: { sessionId: string; planContent: string; projectPath?: string; sourceFile?: string; toolUseId?: string; calledAt?: number }): Record<string, unknown> {
  return {
    title: "",
    content: redactSecrets(p.planContent),
    source: "plan_mode",
    conversation_id: p.sessionId,
    project_path: p.projectPath,
    ...(p.sourceFile ? { source_file: p.sourceFile, tool_use_id: p.toolUseId, called_at: p.calledAt ?? 0 } : {}),
  };
}

/** The plan's short id from the server's answer (an update has had one since this server; an older one answers none). A plan the server says is gone throws PlanDocGoneError. */
export function planAnswerOf(result: { id?: unknown; gone?: boolean; plan_short_id?: string } | null | undefined, onDoc?: (docId: string) => void): string | null {
  if (result?.gone) throw new PlanDocGoneError();
  if (result?.id) onDoc?.(String(result.id));
  return result?.plan_short_id || null;
}

/** Waits after a failed save; one failure more than there are waits and the version is given up (a newer one still goes). */
export const PLAN_RETRY_WAITS_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];
/** A refused token is the daemon's to fix; the version waits this long between looks and no try is counted. */
export const PLAN_AUTH_WAIT_MS = 120_000;
/** ... but only this many looks: then the conversation is flagged `unsaved` and the next start tries again. */
export const PLAN_AUTH_TRIES = 10;
/** The timer never fires sooner than this after it was set. */
const MIN_TIMER_MS = 1_000;
/** A boot sweep makes at most this many save attempts, failed ones too; the rest wait for the next boot. */
export const BACKFILL_SAVE_LIMIT = 100;
/** A boot sweep stops after this many failures in a row (a refusal that will not pass is not one): the server is out of reach. */
const BACKFILL_FAILURES_IN_A_ROW = 3;
/** What the server answers with, in a ConvexError's data, when no later try will change it. */
const REFUSED_FOR_GOOD = new Set(["FORBIDDEN", "NOT_FOUND", "INVALID_SCOPE"]);

/**
 * The doc is found by this key. It ends in a slash on purpose: docs.ts labels a
 * doc by the last part of its source_file and falls back to the doc type when
 * that part is empty, so a plan is not labelled with a conversation id. The
 * server also matches it as a substring in a search, which a person never types.
 */
export const planSourceFile = (conversationId: string): string => `exitplan/${conversationId}/`;

/** The plans an ExitPlanMode names, in transcript order. A tool call without plan text (the plan lives in a file) names none. */
export function planBlocksOf(planTools: ReadonlyArray<{ name: string; input: Record<string, any>; occurrence: string; toolUseId?: string; at?: number }> | undefined): PlanBlock[] {
  const out: PlanBlock[] = [];
  for (const t of planTools ?? []) {
    if (t.name === "ExitPlanMode" && typeof t.input?.plan === "string" && t.input.plan.trim()) out.push({ plan: t.input.plan, occurrence: t.occurrence, toolUseId: t.toolUseId, at: t.at });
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
    if (st.pending) await serial(conversationId, async () => { if (await attempt(deps, conversationId, st) !== "idle") savePlanModeCache(); }).catch(() => {});
  }
  armPlanRetry(deps);
}

/** What an attempt came to: nothing to send, saved, failed (a later try may pass), refused for good, or the doc is gone. */
export type PlanAttempt = "idle" | "saved" | "failed" | "refused" | "gone";

/** One try at the pending version. The caller writes the cache after it. In a sweep a failure is not kept: it is flagged `unsaved` and the next start reads the transcript again. */
async function attempt(deps: PlanVersionDeps, conversationId: string, st: PlanVersionState, sweep = false): Promise<PlanAttempt> {
  const p = st.pending;
  const now = (deps.now ?? Date.now)();
  if (!p || p.notBefore > now) return "idle";
  let answer: unknown;
  try {
    answer = await deps.save({ sessionId: p.sessionId, planContent: p.plan, projectPath: p.projectPath, toolUseId: p.toolUseId, calledAt: p.calledAt, sourceFile: planSourceFile(conversationId), docId: st.docId, onDoc: (id) => { st.docId = id; } });
  } catch (err) {
    const data = (err as { data?: { code?: unknown; message?: unknown } } | null)?.data;
    const code = typeof data?.code === "string" ? data.code : "";
    const message = typeof data?.message === "string" ? data.message : err instanceof Error ? err.message : String(err);
    if (err instanceof PlanDocGoneError) {
      st.gone = true;
      st.pending = undefined;
      deps.log(`Plan doc of session ${p.sessionId.slice(0, 8)} was deleted or archived: the version is not saved`);
      return "gone";
    }
    if (REFUSED_FOR_GOOD.has(code)) {
      st.pending = undefined;
      deps.log(`Plan for session ${p.sessionId.slice(0, 8)} not saved, refused (${code}): ${message}`);
      return "refused";
    }
    if (sweep) {
      st.pending = undefined;
      st.unsaved = true;
      st.unsavedId = p.toolUseId;
      deps.log(`Plan for session ${p.sessionId.slice(0, 8)} not saved by the sweep, the next start tries again: ${message}`);
    } else if (err instanceof AuthExpiredError && (p.authRefusals = (p.authRefusals ?? 0) + 1) <= PLAN_AUTH_TRIES) {
      p.notBefore = now + PLAN_AUTH_WAIT_MS;
    } else if (err instanceof AuthExpiredError || ++p.attempts > PLAN_RETRY_WAITS_MS.length) {
      st.pending = undefined;
      st.unsaved = true;
      st.unsavedId = p.toolUseId;
      deps.log(`Gave up saving plan_mode plan for session ${p.sessionId.slice(0, 8)} after ${err instanceof AuthExpiredError ? `${p.authRefusals} refusals of the token` : `${p.attempts} tries`}, the next start tries again: ${message}`);
    } else {
      p.notBefore = now + PLAN_RETRY_WAITS_MS[p.attempts - 1];
      deps.log(`Failed to sync plan_mode (try ${p.attempts}): ${message}`);
    }
    return "failed";
  }
  const short = typeof answer === "string" && answer ? answer : undefined;
  if (short) st.short = short;
  st.pending = undefined;
  st.gone = undefined;
  // Only the version that never arrived clears the flag: an older one of the same conversation, saved from another file, leaves it.
  if (!st.unsavedId || st.unsavedId === p.toolUseId) { st.unsaved = undefined; st.unsavedId = undefined; }
  planModeSynced.add(p.sessionId);
  if (st.short) planModePlanMap.set(p.sessionId, st.short);
  deps.log(`Synced plan_mode plan ${st.short ?? "(update)"} for session ${p.sessionId.slice(0, 8)} (${p.plan.length} chars)`);
  return "saved";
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
  /** Read by the boot sweep: a failure is flagged, not kept, and a conversation flagged `unsaved` sends its newest block again. */
  sweep?: boolean;
}

/** Take what a pass saw of a session's plan, and send the newest version when the server does not hold it. Never throws. */
export function syncPlanVersions(deps: PlanVersionDeps, o: PlanVersionsOpts): Promise<PlanAttempt> {
  return serial(o.conversationId, async (): Promise<PlanAttempt> => {
    if (!planAdoption.done) adoptOlderPlans(deps.conversationIdOf);
    let st = planModeVersions.get(o.conversationId);
    if (!st && !o.blocks.length) return "idle";
    if (!st && planModeSynced.has(o.sessionId)) st = { ids: [], older: true };
    // A session id the plan was not made under (a remap) reads its plan's short id here, for the tasks it makes.
    if (st?.short && !planModePlanMap.has(o.sessionId)) planModePlanMap.set(o.sessionId, st.short);
    const again = o.sweep && st?.unsaved === true;
    let candidate: PlanBlock | undefined;
    let touched = false;
    for (const b of o.blocks) {
      const id = b.toolUseId ?? b.occurrence;
      const owner = planIdOwner.get(id);
      if (owner && owner !== o.conversationId) continue;
      if (st?.ids.includes(id)) {
        // A version handled already is newer than any new block read before it, and is sent again only when it is the one that never arrived.
        candidate = again && (!st.unsavedId || st.unsavedId === id) ? b : undefined;
        continue;
      }
      st ??= { ids: [] };
      planModeVersions.set(o.conversationId, st);
      notePlanId(o.conversationId, st, id);
      touched = true;
      candidate = b;
    }
    if (!st) return "idle";
    // The newest version wins over one still waiting for a retry. Whether the server already holds it, shows it or has removed the plan is the server's to say.
    if (candidate && !st.older) {
      st.pending = { sessionId: o.sessionId, plan: candidate.plan, toolUseId: candidate.toolUseId, calledAt: candidate.at, projectPath: o.projectPath, attempts: 0, notBefore: 0 };
    }
    // A sweep writes the cache once per transcript, after the attempt; a live pass records the ids first, so a crash mid-save loses neither.
    if (touched && !o.sweep) savePlanModeCache();
    const result = await attempt(deps, o.conversationId, st, o.sweep);
    if (touched || result !== "idle") savePlanModeCache();
    armPlanRetry(deps);
    return result;
  }).catch((err) => { deps.log(`Plan versions failed for session ${o.sessionId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`); return "idle"; });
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
  // A conversation can have several files (a session id that changed): each is read, and the server shows the newest call, so the first one saved does not hide the rest.
  const knownAtStart = new Set(planModeVersions.keys());
  const projects = path.join(deps.home, ".claude", "projects");
  if (!fs.existsSync(projects)) return;
  let saved = 0;
  let tried = 0;
  let failed = 0;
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
      const again = known?.unsaved === true && !known.gone;
      if (!conversationId || (knownAtStart.has(conversationId) && !readIds && !again)) continue;
      if (!readIds && tried >= (deps.limit ?? BACKFILL_SAVE_LIMIT)) { deps.log(`Plan backfill stopped after ${tried} tries; the rest wait for the next start`); return; }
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
                const at = new Date(entry.timestamp).getTime();
                blocks.push({ plan: block.input.plan, occurrence: `${sessionId}:${blocks.length}`, toolUseId: typeof block.id === "string" ? block.id : undefined, ...(typeof entry.timestamp !== "undefined" && Number.isFinite(at) && at > 0 ? { at } : {}) });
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
        const result = await syncPlanVersions(deps, { sessionId, conversationId, blocks, projectPath, sweep: true });
        if (result === "idle" || result === "gone") continue;
        tried++;
        if (result === "saved") { saved++; failed = 0; }
        else if (result === "failed" && ++failed >= BACKFILL_FAILURES_IN_A_ROW) { deps.log(`Plan backfill stopped after ${failed} failed saves in a row; the rest wait for the next start`); return; }
      } catch {
        // Skip individual failures silently
      }
    }
  }
  if (saved > 0) deps.log(`Backfilled ${saved} plan_mode plan(s) from JSONL history`);
}
