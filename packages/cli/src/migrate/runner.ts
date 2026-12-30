/**
 * The bulk-migration runner: `cast migrate run <batch>`, started detached by
 * the executor daemon (migrate_sessions). Drives every row of the batch that
 * names this machine as its executor through the server rail in
 * convex/sessionMigrations.ts:
 *
 *   begin (fence) → wait for the turn to end → quiesce the owner →
 *   transfer → finish (flip + resume + release + unfence) → confirm
 *
 * Kept free of SSH, git and Convex so the sequencing is testable: everything
 * that touches the world comes in through `RunnerIo` (see io.ts for the real
 * one). The rules worth reading:
 *
 *  - A row is fenced BEFORE the idle wait, so messages sent while we wait
 *    queue instead of starting new turns (a busy session would otherwise
 *    never go idle under steady traffic). They ride the resume.
 *  - "Idle" means no turn is in progress. A session stopped at a permission
 *    prompt is not producing and its answer could never arrive through the
 *    fence, so it is moved at once; the prompt re-asks on the destination.
 *  - The wait is bounded by the batch's wait_for_idle_ms; past it the turn is
 *    interrupted (quiesce mode "force"), and the row says so. The person can
 *    end the wait early (Move now), so both facts are read again on every
 *    poll; io.begin tells the server so (rereads_wait).
 *  - Cancel is honoured until the stop: on every poll of the wait, and once
 *    more after the checks and the rehearsal of a move to the cloud. The
 *    server refuses the stop, or the handoff of a host that cannot wake, when
 *    it came later still.
 *  - Sessions sharing one working tree push the tree once per host.
 *  - Either machine can be put on hold (kept for its records, switched off)
 *    while a move waits, so that is asked again before a host is woken, the
 *    agent is stopped (the server's enqueueQuiesce) or anything is copied.
 */

import { mapLimit } from "@codecast/shared/async";
import { MID_TURN_AGENT_STATUSES } from "@codecast/shared/contracts";
import { landedStage, WAITING_FOR_TURN, type MoveRehearsal } from "@codecast/shared/contracts/moveRehearsal";
import { hostUnreachable } from "../hosts/providers/ec2Start.js";

export type RowDirection = "to_cloud" | "to_local";

export interface RunnerRow {
  migration_id: string;
  conversation_id: string;
  session_id: string | null;
  title: string | null;
  short_id: string | null;
  direction: RowDirection;
  from_device_id: string | null;
  to_device_id: string;
  status: string;
  position: number;
  source_path: string | null;
  destination_path: string | null;
  /** Other repositories and folders the move brings (a rehearsal found the session works in them). */
  bring_paths?: string[];
}

export interface RunnerBatch {
  batch_id: string;
  to_device_id: string;
  cancelled_at: number | null;
  wait_for_idle_ms: number;
  interrupt_on_timeout?: boolean;
  /** Back from a cloud host: the conversation comes home, the host checkout's files stay. */
  leave_files?: boolean;
  concurrency: number;
  rows: RunnerRow[];
}

export type BeginResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      conversation_id: string;
      session_id: string;
      direction: RowDirection;
      owner_device_id: string | null;
      owner_is_remote: boolean;
      owner_online: boolean;
      owner_label: string | null;
      to_device_id: string;
      to_label: string | null;
      project_path: string | null;
      git_root: string | null;
      git_remote_url: string | null;
      worktree_name: string | null;
      worktree_branch: string | null;
      agent_status: string | null;
      title: string | null;
    };

export type SessionFacts = {
  status: string;
  batch_cancelled: boolean;
  /** The batch's wait as it stands now: Move now shortens it while the runner waits. Absent from an older server. */
  wait_for_idle_ms?: number;
  interrupt_on_timeout?: boolean;
  owner_device_id: string | null;
  owner_online: boolean;
  agent_status: string | null;
  fenced: boolean;
  /** Why the move may not go on (a machine it needs is held, the session changed machine); absent from a server that does not say. */
  held?: string | null;
};

export type CommandStatus = {
  /** When its daemon took it; unset while nobody has. */
  claimed_at?: number | null;
  executed_at: number | null;
  result: string | null;
  error: string | null;
};

export type TransferResult = {
  /** Where the session's files now live on the destination (its new project_path). */
  destinationPath: string;
  gitRoot?: string;
  /** Where they came from (recorded so a later batch can bring it back). */
  sourcePath: string;
  /** One line stating what the transfer proved. */
  verification: string;
  /** The extra paths a move to the cloud brought, or why one did not cross. */
  brought?: Array<{ local: string; remote: string; kind: "repo" | "folder"; error?: string }>;
};

/** Tells the person which part of a transfer runs now. */
export type Say = (stage: string) => Promise<void>;

export interface RunnerIo {
  now(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  deviceId(): string;

  loadBatch(): Promise<RunnerBatch | null>;
  begin(migrationId: string): Promise<BeginResult>;
  facts(migrationId: string): Promise<SessionFacts | null>;
  /** Why the move may not go on (since it began, a machine it needs was put on hold or the session went to another), or null. */
  hold(migrationId: string): Promise<string | null>;
  report(migrationId: string, patch: { status?: "waiting_idle" | "quiescing" | "transferring" | "switching" | "resuming"; stage?: string }): Promise<void>;
  enqueueQuiesce(migrationId: string, mode: "idle" | "force"): Promise<{ command_id: string | null; target_device_id: string | null }>;
  commandStatus(commandId: string): Promise<CommandStatus | null>;
  finish(migrationId: string, args: { project_path: string; git_root?: string; verification?: string; source_path?: string; interrupted?: boolean }): Promise<{ ok: true; resume_command_id: string | null } | { ok: false; reason: string }>;
  /** Hand a move back from a cloud host that cannot wake to the destination, which resumes the server's copy of the conversation. */
  resumeWithoutSource(migrationId: string, reason: string): Promise<{ ok: true; resume_command_id: string | null } | { ok: false; reason: string }>;
  /** Settles the row, and answers with what it now says: the server judges a landing by the resume itself. */
  confirm(migrationId: string, ok: boolean, detail?: { error?: string; stage?: string }): Promise<{ status: string; error?: string | null }>;
  fail(migrationId: string, error: string, cancelled?: boolean, restore?: boolean): Promise<void>;
  sendNotice(conversationId: string, text: string): Promise<void>;
  deviceOnline(deviceId: string): Promise<boolean>;

  /** Wake and resolve the cloud host behind a device id (throws when this machine cannot reach it). */
  prepareHost(deviceId: string): Promise<void>;
  /** Why the cloud host could not run a Claude session now (it has no live
   *  login and this machine has none to give it), or null when it can. */
  hostLoginGap(deviceId: string): Promise<string | null>;
  /** Why the cloud host's cast cannot take the session, or null when it can:
   *  hosts/updateHost castForPrepare says which version a start needs there
   *  and when it may install one. */
  hostCastGap(deviceId: string, session?: string): Promise<string | null>;
  /** Whether the cloud host can take one more session now (cloud/hostHeadroom):
   *  `refuse` when it is out of memory, `small` when it has room but less memory
   *  than the session's repo declares it needs to typecheck and run its dev server. */
  hostRoom(deviceId: string, facts: Extract<BeginResult, { ok: true }>): Promise<{ refuse?: string; small?: string }>;
  /** A dry run of the move on this machine (rehearse.ts), while the session still runs here. */
  rehearse(facts: Extract<BeginResult, { ok: true }>, bring: string[]): Promise<MoveRehearsal>;
  transferToCloud(facts: Extract<BeginResult, { ok: true }>, opts: { skipTree: boolean; pushedHead?: string; bring: string[]; say?: Say }): Promise<TransferResult & { localCwd: string; pushedHead?: string }>;
  transferToLocal(facts: Extract<BeginResult, { ok: true }>, opts?: { leaveFiles?: boolean; say?: Say }): Promise<TransferResult>;
  /** The reorientation notice for the moved agent, from what the transfer proved and what the rehearsal found. */
  notice(facts: Extract<BeginResult, { ok: true }>, transfer: TransferResult, outsideOnSource?: Array<{ name: string; via?: string }>, rehearsal?: MoveRehearsal): string | null;
}

/** Statuses that mean "a turn is being produced"; the wait is for these to end. */
export const WAIT_FOR_STATUSES: ReadonlySet<string> = new Set(
  [...MID_TURN_AGENT_STATUSES].filter((s) => s !== "permission_blocked"),
);

export const IDLE_POLL_MS = 2_000;
export const COMMAND_POLL_MS = 2_000;
/** After the source refused to stop for a turn no status shows yet, how long until it is asked again. */
export const STOP_RETRY_MS = 15_000;
/** Longer than the queue's 5-minute command TTL: an unclaimed command is dead by then. */
export const COMMAND_TIMEOUT_MS = 6 * 60_000;
/** Past the time the resume can still be picked up, so one nobody took by then is known never to run. */
export const RESUME_CONFIRM_TIMEOUT_MS = COMMAND_TIMEOUT_MS;
export const DEVICE_ONLINE_TIMEOUT_MS = 150_000;

const short = (s: string | null | undefined) => (s ? s.slice(0, 8) : "?");
const minutes = (ms: number) => `${Math.max(1, Math.round(ms / 60_000))}m`;

export function describeRow(row: RunnerRow): string {
  return `${row.short_id ?? short(row.conversation_id)}${row.title ? ` "${row.title.slice(0, 40)}"` : ""}`;
}

// A transfer of a big repo runs for many minutes in one call. The row says so
// on a beat, with how long it has run: the person sees it is alive, and the
// server's reaper (STALE_MIGRATION_MS) never mistakes a slow copy for a dead runner.
export const TRANSFER_REPORT_MS = 60_000;

export async function whileReporting<T>(io: Pick<RunnerIo, "report" | "now">, id: string, stage: string, work: (say: Say) => Promise<T>, everyMs = TRANSFER_REPORT_MS): Promise<T> {
  const started = io.now();
  const say: Say = async (next) => {
    stage = next;
    await io.report(id, { status: "transferring", stage });
  };
  await say(stage);
  const beat = setInterval(() => {
    void io.report(id, { status: "transferring", stage: `${stage} (${minutes(io.now() - started)} so far)` }).catch(() => {});
  }, everyMs);
  try {
    return await work(say);
  } finally {
    clearInterval(beat);
  }
}

/** Poll a daemon command until it reports or the TTL has surely killed it. */
export async function awaitCommand(io: Pick<RunnerIo, "commandStatus" | "now" | "sleep">, commandId: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<CommandStatus | null> {
  const deadline = io.now() + timeoutMs;
  for (;;) {
    const st = await io.commandStatus(commandId);
    if (st?.executed_at) return st;
    if (io.now() >= deadline) return null;
    await io.sleep(COMMAND_POLL_MS);
  }
}

export async function awaitDeviceOnline(io: RunnerIo, deviceId: string, timeoutMs = DEVICE_ONLINE_TIMEOUT_MS): Promise<boolean> {
  const deadline = io.now() + timeoutMs;
  for (;;) {
    if (await io.deviceOnline(deviceId)) return true;
    if (io.now() >= deadline) return false;
    await io.sleep(IDLE_POLL_MS);
  }
}

export type RowOutcome = { migration_id: string; outcome: "done" | "failed" | "skipped" | "cancelled"; detail?: string };

/**
 * Coordinates tree pushes between rows that share a working tree: the first
 * row to claim a (host, cwd) pushes it; later rows await that and skip it.
 */
export class SharedTreeLedger {
  private pushes = new Map<string, Promise<{ pushed: boolean; head?: string }>>();
  private resolvers = new Map<string, (r: { pushed: boolean; head?: string }) => void>();
  /** Returns true when THIS caller owns the push for the key. */
  claim(key: string): boolean {
    if (this.pushes.has(key)) return false;
    let resolve!: (r: { pushed: boolean; head?: string }) => void;
    this.pushes.set(key, new Promise((r) => { resolve = r; }));
    this.resolvers.set(key, resolve);
    return true;
  }
  /** How the owner's push ended: pushed, with the commit it landed (the folder's snapshot), or released after a failure. */
  async awaitPushed(key: string): Promise<{ pushed: boolean; head?: string }> {
    return this.pushes.get(key) ?? { pushed: false };
  }
  settle(key: string, head?: string): void {
    this.resolvers.get(key)?.({ pushed: true, head });
  }
  /** A failed push must not leave followers waiting forever, nor let them believe the tree arrived: they push themselves. */
  release(key: string): void {
    this.resolvers.get(key)?.({ pushed: false });
    this.pushes.delete(key);
    this.resolvers.delete(key);
  }
}

/**
 * What the session reads after it was brought back without its host: the
 * conversation came from the server, so whatever the host held outside it
 * (uncommitted edits, files it wrote) did not come along.
 */
export function sourceLostNotice(from: string | null | undefined, to: string | null | undefined, projectPath: string | null | undefined): string {
  const host = from ?? "the cloud host";
  return `[codecast] This session moved to ${to ?? "this machine"} because ${host} cannot be started. It resumed from the conversation codecast keeps, without copying anything from ${host}: uncommitted changes and files that existed only there${projectPath ? ` (under ${projectPath})` : ""} are not on this machine. Check the working tree here before relying on earlier edits, and redo or recover what is missing.`;
}

export async function migrateRow(
  io: RunnerIo,
  batch: RunnerBatch,
  row: RunnerRow,
  ledger: SharedTreeLedger,
): Promise<RowOutcome> {
  const id = row.migration_id;
  const tag = describeRow(row);
  const begun = await io.begin(id);
  if (!begun.ok) {
    io.log(`skip ${tag}: ${begun.reason}`);
    return { migration_id: id, outcome: "skipped", detail: begun.reason };
  }
  const facts = begun;
  // Set once the session's running agent was stopped for the move: a failure
  // after that restarts it where it is.
  let stoppedRunning = false;
  // What the source's quiesce named as started outside the agent's tree; its release stops all but the tmux sessions.
  let outside: Array<{ name: string; via?: string }> = [];
  // Whether the stop cut a turn, by the status the source itself read; unset when it named none.
  let interrupted: boolean | undefined;
  const fail = async (error: string): Promise<RowOutcome> => {
    io.log(`FAILED ${tag}: ${error}${stoppedRunning ? " (restarting it here)" : ""}`);
    await io.fail(id, error, false, stoppedRunning);
    return { migration_id: id, outcome: "failed", detail: error };
  };
  const settle = async (ok: boolean, text: string): Promise<RowOutcome> => {
    const said = await io.confirm(id, ok, ok ? { stage: text } : { error: text });
    if (said.status === "done") return { migration_id: id, outcome: "done", ...(ok ? { detail: text } : {}) };
    const detail = said.error ?? text;
    io.log(`${tag}: ${detail}`);
    return { migration_id: id, outcome: said.status === "cancelled" ? "cancelled" : "failed", detail };
  };
  const refuseHeld = async () => {
    const why = await io.hold(id);
    if (why) throw new Error(`${why}; the session was left where it is`);
  };
  // The handoff is done; wait for the destination to take the resume. `stage`
  // is what the row says once it has.
  const confirmResume = async (resumeCommandId: string | null, stage: string): Promise<RowOutcome> => {
    const dest = facts.to_label ?? "the destination";
    const st = resumeCommandId ? ((await awaitCommand(io, resumeCommandId, RESUME_CONFIRM_TIMEOUT_MS)) ?? (await io.commandStatus(resumeCommandId))) : null;
    // "expired_ttl" is the queue closing the command, whether nobody took it or its daemon is still at work on it.
    if (st?.executed_at && st.error !== "expired_ttl") return st.error ? settle(false, `moved, but the resume on ${dest} failed: ${st.error}`) : settle(true, stage);
    const claimed = !!st?.claimed_at;
    // A Run here has landed either way. A safe move to a cloud host counts only once the session runs there.
    if (batch.interrupt_on_timeout !== false || facts.direction === "to_local") return settle(true, landedStage(dest, claimed));
    return settle(false, !resumeCommandId
      ? "The session moved, but no destination resume was queued. Open it on the destination before retrying."
      : claimed
        ? `Moved to ${dest}, which took its resume and is still starting it. Open it on that machine before retrying.`
        : `Moved to ${dest}, but that machine never picked up its resume. The next message sent to it starts it there. Open it on that machine before retrying.`);
  };
  try {
    // ── 1. wait for the turn to end (fenced, so nothing new starts) ─────────
    const waitStarted = io.now();
    let deadline = waitStarted + Math.max(0, batch.wait_for_idle_ms);
    let mayInterrupt = batch.interrupt_on_timeout !== false;
    let status = facts.agent_status;
    // The turn's status, and what the person changed meanwhile (Cancel, Move now).
    const reread = async (): Promise<RowOutcome | null> => {
      const f = await io.facts(id);
      if (!f) return fail("the migration row disappeared");
      if (f.batch_cancelled) {
        io.log(`cancelled ${tag} before the transfer started`);
        await io.fail(id, "cancelled before the transfer started", true);
        return { migration_id: id, outcome: "cancelled" };
      }
      if (f.held) return fail(`${f.held}; the session was left where it is`);
      status = f.agent_status;
      if (f.wait_for_idle_ms !== undefined) deadline = waitStarted + Math.max(0, f.wait_for_idle_ms);
      if (f.interrupt_on_timeout !== undefined) mayInterrupt = f.interrupt_on_timeout;
      return null;
    };
    // The server said no: because the person cancelled, or for the reason it gave.
    const refused = async (reason: string): Promise<RowOutcome> => (await reread().catch(() => null)) ?? fail(reason);
    const poll = async () => { await io.sleep(IDLE_POLL_MS); return reread(); };
    // Waking and reaching the cloud host the session leaves takes seconds to
    // minutes: do it while the turn finishes. A failure surfaces at the step that needs it.
    if (facts.direction === "to_local" && facts.owner_device_id && WAIT_FOR_STATUSES.has(status ?? "")) {
      void io.prepareHost(facts.owner_device_id).catch(() => {});
    }
    let said: string | undefined;
    let forced = false;
    // Until the turn ends, or the person's wait for it does: then `forced`,
    // where the move may cut a turn. `raced` is why the source refused to stop:
    // a turn began after the last look, and the status read here may not show it yet.
    const waitForTurn = async (raced?: string): Promise<RowOutcome | null> => {
      let unseen = raced !== undefined;
      const askAgainAt = io.now() + STOP_RETRY_MS;
      for (;;) {
        const busy = WAIT_FOR_STATUSES.has(status ?? "");
        if (busy) unseen = false;
        if (!busy && !unseen) return null;
        if (io.now() >= deadline) {
          if (!mayInterrupt) return fail(raced === undefined ? "The session is still busy; it was left running on its original machine. Retry when the turn finishes." : "The session started another turn; it was left running on its original machine.");
          forced = true;
          return null;
        }
        if (!busy && io.now() >= askAgainAt) return null;
        const stage = `${WAITING_FOR_TURN} (${busy ? `${status}; up to ${minutes(deadline - io.now())} more` : `one started just now: ${raced}`})`;
        if (stage !== said) await io.report(id, { status: "waiting_idle", stage });
        said = stage;
        const ended = await poll();
        if (ended) return ended;
      }
    };
    const ended = await waitForTurn();
    if (ended) return ended;
    await refuseHeld();
    if (forced) io.log(`${tag}: still ${status} after the idle window — interrupting the turn`);
    else if (status === "permission_blocked") io.log(`${tag}: stopped at a permission prompt — moving now; the prompt re-asks on the destination`);

    const prepareDestination = async (stage: "waiting_idle" | "transferring") => {
      await refuseHeld();
      await io.report(id, { status: stage, stage: `waking ${facts.to_label ?? "the cloud host"}` });
      await io.prepareHost(facts.to_device_id);
      return awaitDeviceOnline(io, facts.to_device_id);
    };
    const prepareBeforeStop = facts.direction === "to_cloud" && batch.interrupt_on_timeout === false;
    if (prepareBeforeStop && !(await prepareDestination("waiting_idle"))) return fail(`${facts.to_label ?? "the cloud host"} never came online; the session was left running locally`);

    // A session moved to a host with no login resumes on "Login expired", and
    // stopping it here already killed what it ran in the background: refuse first.
    // A host out of memory stalls every step of the move in swap and then the
    // session itself: refuse while the session still runs here.
    let small: string | undefined;
    if (facts.direction === "to_cloud") {
      await io.report(id, { status: "waiting_idle", stage: `checking ${facts.to_label ?? "the cloud host"}` });
      const gap = await io.hostLoginGap(facts.to_device_id);
      if (gap) return fail(`${facts.to_label ?? "the cloud host"} has no Claude login (${gap}); the session was left running here`);
      const castGap = await io.hostCastGap(facts.to_device_id, facts.session_id);
      if (castGap) return fail(`${castGap}; the session was left running here`);
      const room = await io.hostRoom(facts.to_device_id, facts);
      if (room.refuse) return fail(`${facts.to_label ?? "the cloud host"} has no room for another session (${room.refuse}); the session was left running here. Free memory there (stop sessions on it) or move it to a bigger host`);
      if (room.small) {
        small = room.small;
        io.log(`${tag}: ${facts.to_label ?? "the cloud host"} is smaller than this repo needs (${small}); moving it anyway`);
      }
    }

    // A dry run of the transfer while the session still runs here: what would
    // fail it refuses the move now, and what the host lacks goes in the notice.
    let rehearsal: MoveRehearsal | undefined;
    if (facts.direction === "to_cloud") {
      await io.report(id, { status: "waiting_idle", stage: "rehearsing the move" });
      try {
        rehearsal = await io.rehearse(facts, row.bring_paths ?? []);
      } catch (err) {
        io.log(`${tag}: rehearsal could not run (${err instanceof Error ? err.message : String(err)}); moving without it`);
      }
      if (rehearsal?.blockers.length) return fail(`${rehearsal.blockers.join("; ")}; the session was left running here`);
      const ended = await reread();
      if (ended) return ended;
    }

    // ── 2. quiesce the current owner so the transcript is final ─────────────
    // For a move back, the owner is the cloud host: wake it and wait for its
    // daemon before asking, or the command dies in the queue unclaimed.
    if (facts.direction === "to_local") {
      if (!facts.owner_device_id) return fail("the session has no owner device to bring it back from");
      await io.report(id, { status: "quiescing", stage: `waking ${facts.owner_label ?? "the cloud host"}` });
      try {
        await io.prepareHost(facts.owner_device_id);
      } catch (err) {
        if (!hostUnreachable(err)) throw err;
        // The host will not come back (its account refuses to start it, or it
        // is gone), so nothing runs there and nothing waits to be stopped. The
        // destination resumes the conversation the server holds, as Run on
        // this device does for a laptop gone dark; files only on the host stay there.
        const why = err instanceof Error ? err.message : String(err);
        io.log(`${tag}: ${why}; resuming it from the synced conversation instead`);
        const fin = await io.resumeWithoutSource(id, `${facts.owner_label ?? "the cloud host"} cannot wake (${why.split("\n")[0]})`);
        if (!fin.ok) return refused(`handoff refused: ${fin.reason}`);
        await io.sendNotice(facts.conversation_id, sourceLostNotice(facts.owner_label, facts.to_label, facts.project_path));
        return confirmResume(fin.resume_command_id, `running on ${facts.to_label ?? "the destination"}, resumed from the synced conversation (files on ${facts.owner_label ?? "the cloud host"} were not brought)`);
      }
      if (!(await awaitDeviceOnline(io, facts.owner_device_id))) {
        return fail(`${facts.owner_label ?? "the cloud host"} never came online`);
      }
    }
    for (;;) {
      const mode = forced ? "force" : "idle";
      let q: Awaited<ReturnType<RunnerIo["enqueueQuiesce"]>>;
      try {
        q = await io.enqueueQuiesce(id, mode);
      } catch (err) {
        // Cancel pressed after the last poll: the server refuses the stop, and the session keeps running where it is.
        return refused(err instanceof Error ? err.message : String(err));
      }
      if (!q.command_id) break; // nobody runs it — nothing to stop
      const st = await awaitCommand(io, q.command_id);
      if (!st) return fail(`the daemon on ${facts.direction === "to_local" ? (facts.owner_label ?? "the cloud host") : "this machine"} did not pick up the stop command (is it online and up to date?)`);
      if (st.error) return fail(`could not stop the session: ${st.error}`);
      let parsed: any = {};
      try { parsed = st.result ? JSON.parse(st.result) : {}; } catch { /* non-JSON result: treat as done */ }
      if (parsed.quiesced === true && parsed.had_pane) stoppedRunning = true;
      if (parsed.quiesced === true && Array.isArray(parsed.outside)) outside = parsed.outside;
      if (parsed.quiesced === true && typeof parsed.status === "string") interrupted = MID_TURN_AGENT_STATUSES.has(parsed.status);
      if (parsed.quiesced === false) {
        const why = String(parsed.reason ?? "busy");
        if (forced) return fail(`could not stop the session: ${why}`);
        // A turn began between our check and the stop: wait it out like the first.
        said = undefined;
        const ended = await waitForTurn(why);
        if (ended) return ended;
        continue;
      }
      break;
    }

    // ── 3. transfer ─────────────────────────────────────────────────────────
    let transfer: TransferResult;
    if (facts.direction === "to_cloud") {
      if (!prepareBeforeStop && !(await prepareDestination("transferring"))) {
        return fail(`${facts.to_label ?? "the cloud host"} never came online`);
      }
      // Sessions that share a working tree push it once per host.
      const key = `${facts.to_device_id}:${facts.project_path ?? facts.session_id}`;
      let owner = ledger.claim(key);
      let pushedHead: string | undefined;
      while (!owner) {
        await io.report(id, { status: "transferring", stage: "waiting for a sibling session to push the shared worktree" });
        const sibling = await ledger.awaitPushed(key);
        if (sibling.pushed) { pushedHead = sibling.head; break; }
        owner = ledger.claim(key);
      }
      try {
        await refuseHeld();
        const t = await whileReporting(io, id, owner ? "copying the files and conversation" : "copying the conversation",
          (say) => io.transferToCloud(facts, { skipTree: !owner, pushedHead, bring: row.bring_paths ?? [], say }));
        transfer = t;
        if (owner) ledger.settle(key, t.pushedHead);
      } catch (err) {
        if (owner) ledger.release(key);
        throw err;
      }
    } else {
      await refuseHeld();
      transfer = await whileReporting(io, id, "finding its folder here", (say) => io.transferToLocal(facts, { leaveFiles: !!batch.leave_files, say }));
    }
    if (small) {
      transfer = { ...transfer, verification: `${transfer.verification}. This host is too small for the repo's real work: ${small}. Expect its whole-program typecheck (cast check) and dev server (cast dev) to run out of memory here; run them through a worker on a bigger machine (cast spawn --subagent) or ask for the host to be resized (cast hosts resize)` };
    }
    io.log(`${tag}: ${transfer.verification}`);

    // ── 4. flip ─────────────────────────────────────────────────────────────
    await io.report(id, { status: "switching", stage: `handing the session to ${facts.to_label ?? "the destination"}` });
    const fin = await io.finish(id, {
      project_path: transfer.destinationPath,
      git_root: transfer.gitRoot,
      verification: transfer.verification,
      source_path: transfer.sourcePath,
      ...(interrupted === undefined ? {} : { interrupted }),
    });
    if (!fin.ok) return fail(`handoff refused: ${fin.reason}`);
    const notice = io.notice(facts, transfer, outside, rehearsal);
    if (notice) await io.sendNotice(facts.conversation_id, notice);

    // ── 5. confirm the resume landed ────────────────────────────────────────
    const confirmed = await confirmResume(fin.resume_command_id, forced ? `running on ${facts.to_label ?? "the destination"} (its turn was interrupted to move it)` : `running on ${facts.to_label ?? "the destination"}`);
    if (confirmed.outcome === "done") io.log(`done ${tag} → ${transfer.destinationPath}${confirmed.detail ? ` (${confirmed.detail})` : ""}`);
    return confirmed;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Run every queued row of the batch that this machine executes, `concurrency`
 * at a time, in batch order. Returns the outcomes (the process exit code is
 * the caller's call: a batch with one failed row still moved the rest).
 */
export async function runBatch(io: RunnerIo, opts: { concurrency?: number } = {}): Promise<RowOutcome[]> {
  const batch = await io.loadBatch();
  if (!batch) throw new Error("no such batch (or it belongs to another account)");
  const mine = batch.rows.filter((r) => r.status === "queued").sort((a, b) => a.position - b.position);
  io.log(`batch ${batch.batch_id}: ${mine.length} queued row(s) for this machine (device ${short(io.deviceId())}), concurrency ${opts.concurrency ?? batch.concurrency}`);
  if (mine.length === 0) return [];
  const ledger = new SharedTreeLedger();
  const width = Math.max(1, opts.concurrency ?? batch.concurrency ?? 1);
  const outcomes = await mapLimit(mine, width, async (row): Promise<RowOutcome> => {
    try {
      return await migrateRow(io, batch, row, ledger);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      io.log(`FAILED ${describeRow(row)}: ${detail} (the runner kept going)`);
      await io.fail(row.migration_id, detail, false, true).catch(() => {});
      return { migration_id: row.migration_id, outcome: "failed", detail };
    }
  });
  const tally = outcomes.reduce((acc, o) => ({ ...acc, [o.outcome]: (acc[o.outcome] ?? 0) + 1 }), {} as Record<string, number>);
  io.log(`batch ${batch.batch_id} finished: ${Object.entries(tally).map(([k, n]) => `${n} ${k}`).join(", ") || "nothing to do"}`);
  return outcomes;
}
