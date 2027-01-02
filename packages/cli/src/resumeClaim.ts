import { undoRebuilds } from "./transcriptRebuild.js";

/**
 * One resume's hold on its session. A resume that outlives the in-flight guard
 * is taken for dead and a later one takes over, so two can be running at once
 * on a loaded machine. These rules leave one of them launching the agent.
 */
export type ResumeClaim = {
  /** The other resume that holds the session now, while it runs. */
  successor(): Promise<boolean> | undefined;
  /** Hold the session, whoever held it, and keep the guard from expiring until release(). */
  take(): void;
  /** Keep the guard from expiring while this resume still holds the session. */
  hold(): void;
  /** Stop renewing: the guard's clock runs from here. */
  release(): void;
  /** Whether this session's agents were stopped since this resume began (noteResumeStopped). */
  stopped(): boolean;
  /** Whether the session may still start on this machine: not killed, not moved to another. */
  mayStart(): Promise<boolean>;
};

const renamed = new Map<string, string[]>();
const sessionMaps: SessionMap<unknown>[] = [];

/** Every id this session has run under since the daemon started, the given one included, the one it runs under now last. */
export function sessionIdsOf(sessionId: string | null | undefined): string[] {
  return sessionId ? renamed.get(sessionId) ?? [sessionId] : [];
}

/** One entry per session, whichever of its ids asks. Two entries for one session is how it gets two agents. */
export class SessionMap<V> extends Map<string, V> {
  constructor() { super(); sessionMaps.push(this as SessionMap<unknown>); }
  override get(id: string): V | undefined { return super.get(sessionIdsOf(id)[0] ?? id); }
  override has(id: string): boolean { return super.has(sessionIdsOf(id)[0] ?? id); }
  override set(id: string, value: V): this { return super.set(sessionIdsOf(id)[0] ?? id, value); }
  override delete(id: string): boolean { return super.delete(sessionIdsOf(id)[0] ?? id); }
}

/**
 * A session goes on under a new id (a forked one's first resume, a rebuilt
 * transcript): a stop, a resume or a repair naming either id is one of both.
 * With an entry under each, the new id's stays, and the old one's resume finds
 * it there and waits for it.
 */
export function noteSessionRenamed(from: string, to: string): void {
  if (sessionIdsOf(from).at(-1) === to) return;
  const entries = sessionMaps.map((map) => {
    const value = map.has(to) ? map.get(to) : map.get(from);
    const had = map.has(to) || map.has(from);
    map.delete(from);
    map.delete(to);
    return { map, value, had };
  });
  const ids = [...new Set([...sessionIdsOf(from), ...sessionIdsOf(to)])].filter((id) => id !== to).concat(to);
  for (const id of ids) renamed.set(id, ids);
  for (const { map, value, had } of entries) if (had) map.set(to, value);
}

/** The resume running for each session, and when its guard's clock last started. */
export const resumeInFlight = new SessionMap<Promise<boolean>>();
export const resumeInFlightStarted = new SessionMap<number>();

/** The largest window resumeReadinessPollMs can return. */
export const MAX_RESUME_READINESS_POLL_MS = 120_000;

// How long to wait for a cold-resumed agent to render its prompt before giving up.
// A `claude --resume` replays the whole transcript on boot, so the window scales
// with JSONL size. The floor was 15s, which was too tight for a from-scratch
// (reconstituted) session — the boot would still be initializing when the poll
// gave up, and the optimistic inject pasted into a half-booted/dead shell. 30s
// floor gives a normal cold boot room to finish.
//
// The 500KB step exists because the old 1MB boundary put an 880KB transcript in
// the 30s tier while Claude needed 38-71s to render its prompt for it — so every
// restart of that session reported a timeout even when the boot was fine.
export function resumeReadinessPollMs(jsonlSizeBytes: number): number {
  if (jsonlSizeBytes > 10_000_000) return 120_000;
  if (jsonlSizeBytes > 1_000_000) return 90_000;
  if (jsonlSizeBytes > 500_000) return 60_000;
  return 30_000;
}

// Must stay STRICTLY LARGER than the longest a single resume can legitimately
// take, or the guard expires under a healthy resume and admits a second one into
// the SAME tmux name — observed live on jx78ksdh85pw: the first resume ran 128s
// (see resumeReadinessPollMs), the 120s guard called it stale, and the second
// attempt died on `duplicate session: cc-resume-c731de13` after typing a second
// `claude --resume` line into the pane the first was still booting. Derived from
// the readiness ceiling plus setup (kill, new-session, JSONL relocate, model
// scan) so raising a tier can never silently re-open that window.
export const RESUME_IN_FLIGHT_TIMEOUT_MS = MAX_RESUME_READINESS_POLL_MS + 60_000;

const stopsOf = new Map<string, number>();

/** A kill, a move away or a backend switch sweeps this session's agents: a resume from before it must not start one after it, and a rebuild under way puts the transcript back. */
export function noteResumeStopped(sessionId: string | null | undefined): void {
  for (const id of sessionIdsOf(sessionId)) stopsOf.set(id, (stopsOf.get(id) ?? 0) + 1);
  undoRebuilds(sessionIdsOf(sessionId));
}

/** Whether the session was stopped since this call. Taken when work begins that would start its agent. */
export function stopWatch(sessionId: string): () => boolean {
  const before = stopsOf.get(sessionId);
  return () => stopsOf.get(sessionId) !== before;
}

/** A resume that settled is no longer in flight. */
export function forgetResumeInFlight(sessionId: string): void {
  resumeInFlight.delete(sessionId);
  resumeInFlightStarted.delete(sessionId);
}

/** A sweep's end: a resume in flight is not joined, and launches nothing. A sweep counts itself first too, or a resume waiting on the one it kills wakes uncounted. */
export function dropResumeInFlight(sessionId: string): void {
  forgetResumeInFlight(sessionId);
  noteResumeStopped(sessionId);
}

export function resumeClaim(
  sessionId: string,
  inFlight: Map<string, Promise<boolean>>,
  startedAt: Map<string, number>,
  own: () => Promise<boolean>,
  touchMs: () => number,
  mayStart: () => Promise<boolean>,
  /** The stop watch of the longer work this resume is part of. */
  outer?: () => boolean,
): ResumeClaim {
  const stopped = stopWatch(sessionId);
  let timer: ReturnType<typeof setInterval> | undefined;
  const touch = () => { if (inFlight.get(sessionId) === own()) startedAt.set(sessionId, Date.now()); };
  const release = () => { if (timer) { clearInterval(timer); timer = undefined; touch(); } };
  const hold = () => { release(); touch(); timer = setInterval(touch, touchMs()); };
  return {
    successor: () => { const current = inFlight.get(sessionId); return current === own() ? undefined : current; },
    take: () => { inFlight.set(sessionId, own()); hold(); },
    hold,
    release,
    stopped: () => stopped() || !!outer?.(),
    mayStart,
  };
}

/** A resume that stood down for a reason that is no failure: a cancelled transfer, a session no longer here. */
export function noteResumeCancelled(sessionId: string): void {
  cancelledAt.set(sessionId, ++cancelEpoch);
}
const cancelledAt = new SessionMap<number>();
let cancelEpoch = 0;

/**
 * Resumes, and repairs a resume that failed. One that failed because the
 * session was stopped is no failure: a repair would rewrite a transcript that
 * may be moving to another machine, then start a second agent.
 */
export async function resumeOrRepair(
  sessionId: string,
  resume: () => Promise<boolean>,
  repair: () => Promise<boolean>,
): Promise<"resumed" | "repaired" | "cancelled" | null> {
  const startedAt = cancelEpoch, stopped = stopWatch(sessionId);
  const cancelled = () => stopped() || (cancelledAt.get(sessionId) ?? 0) > startedAt;
  if (await resume()) return "resumed";
  if (cancelled()) return "cancelled";
  if (await repair()) return "repaired";
  return cancelled() ? "cancelled" : null;
}

/** Test seam: stalls a resume on either side of its last look, or once its pane exists and is not tagged yet. */
export const resumeStallsForTests: { beforeLook?: () => Promise<void>; afterLook?: () => Promise<void>; paneSetup?: () => Promise<void> } = {};

/**
 * The last look for a live agent before a resume launches one. When a later
 * resume has taken over, this one waits for it and looks again, so it reuses
 * that agent and its message still lands. When nothing is live and nobody else
 * is at it, it takes the claim in the same step, so no later resume can take
 * over between the look and the launch. Without both, a moved session ended up
 * with two agents, in panes of different names (2026-12-26).
 *
 * A resume can outlast the session's stay here. "closed" when it was stopped or
 * moved away meanwhile: a stop is counted, because the lifecycle check lets a
 * resume a person started past a kill.
 */
export async function lookThenClaim<T>(probe: () => Promise<T>, isLive: (found: T) => boolean, claim?: ResumeClaim): Promise<T | "closed"> {
  await resumeStallsForTests.beforeLook?.();
  let waited: Promise<boolean> | undefined;
  for (;;) {
    const before = claim?.successor();
    const found = await probe();
    if (isLive(found)) return found;
    if (claim?.stopped()) return "closed";
    let other = claim?.successor() ?? before;
    if (claim && waited && (!other || other === waited)) {
      if (!(await claim.mayStart()) || claim.stopped()) return "closed";
      other = claim.successor(); // one that came during the check
    }
    if (!other || other === waited) {
      claim?.take();
      await resumeStallsForTests.afterLook?.();
      return found;
    }
    await other.catch(() => false);
    waited = other;
  }
}
