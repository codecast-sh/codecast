// The server's lease on a repository's merges and the deploys that go with them
// (convex repoLeases.ts), from any machine, granted in the order takers asked:
// the Merge station holds it from before its rebase to the landed sha, `cast
// ship checkout` from its first before-push deploy to its push, and `cast repo
// lease` around a command. A holder renews it every minute; a holder that dies
// frees it within the lease's ten minutes.
//
// A holder can lose it without dying: a laptop that sleeps past the lease
// comes back to a lease someone else took. So the background renewal marks the
// lease lost when the server says another holds it or when a renewal fails and
// none has succeeded for half the lease, and `assertHeld` asks the server
// outright before anything that must happen under it. The age of the last
// answer alone never decides: a holder that stood still for nine minutes asks
// again, and the server says whether the lease is still its own. ct-119876's
// Land, approved and green, was sent back on that age while the server still
// held its lease.
//
// An ask the lease did not answer (the network, its gateway, or any fault
// Convex raises around the call, in whatever words) is asked again with the
// same token, backing off, so neither a waiter nor a holder gives up its place
// for it. Only the lease's own refusals and a 4xx end the wait (leaseAnswered).
// ct-111127 lost its place 28th in line, and ct-111828 8th, each to a Convex
// fault whose wording the CLI did not list yet. A renewal that hangs is such a
// fault once RENEW_LIMIT_MS has passed, and an answer read later than that says
// nothing about now: the process may have stood still between the two.
//
// A holder whose own process is stopped (a laptop asleep, a machine out of memory and swapping) renews nothing while it is, and the server
// lets the lease lapse to the next in line. Nothing inside the process can renew through that, so the holder says it
// as it happens: a renewal the timer fires late names how long this machine stopped, a renewal that fails names the
// fault, and the lease found lost says why (who holds it now, how long since the server last answered), which onLost
// hands on to the line the station ends on. ct-115373's Land lost the lease 29 minutes into a convex deploy on a host
// that had run out of memory and said only that it was lost.
//
// A holder that lives but does nothing would keep it forever, so each renewal
// carries how long the step it runs has shown no progress (stepProgress.ts),
// and a holder stalled past STALL_MS gives it up to the line and stops.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import os from "node:os";
import type { Idle, StepProgress } from "./stepProgress.js";

export type LeasePost = (path: string, body: Record<string, unknown>) => Promise<any>;

export type RepoLease = {
  /** True only when the server has just answered that this holder still holds it. */
  assertHeld: () => Promise<boolean>;
  /** Take it back after losing it, trying until `waitMs` has passed (once, by default). */
  retake: (waitMs?: number) => Promise<boolean>;
  /** Have the release that ends this hold keep the taker a place in line: a new place is asked for with a fresh token
   *  while this one still holds (so the server queues it behind everyone waiting now), and its token is left in
   *  `file` (keepPlaceIn's file) for the taker's next run, which asks again in that place. */
  requeue?: (file: string) => void;
  release: () => Promise<void>;
  /** Give the lease to the next in line and keep this holder's place in the line, for a taker that will run again once
   *  it has fixed what its turn found: the token to ask again with, and until when the server keeps the place. Null when
   *  the server would not park it (it has no park, or this holder lost the lease), and the lease was released instead. */
  park: () => Promise<KeptPlace | null>;
};
export type KeptPlace = { token: string; until: number };

const POLL_MS = 5000;
/** How many times a park the server did not answer is asked, before the holder releases instead. */
const PARK_ASKS = 3;
/** The longest a failed ask waits before asking again: a third of the minute the server keeps a waiter's place without
 *  hearing from it (convex repoLeases.ts WAITER_STALE_MS), so a run of refusals still lands three asks inside it. */
const ASK_AGAIN_MAX_MS = 20_000;
const RENEW_MS = 60_000;
/** How long one renewal may take to be answered: past the request's own time limit (cliHttp.ts), whose words are
 *  better, and inside RENEW_MS, so a hung one is over before the next is due. */
const RENEW_LIMIT_MS = 50_000;
/** Half the server's ten-minute lease: a holder that has not renewed for this long may have lost it. */
const STALE_MS = 5 * 60_000;
/** How long a held step may show no progress before its holder gives the lease up: the server's STALL_MS. */
export const STALL_MS = 10 * 60_000;

/** A server older than the lease has no route for it (castApi missingRouteError): the one failure a holder goes on without. */
export const leaseRouteMissing = (err: unknown) => /has no \/cli\/repo-lease route/.test(errorText(err));

/** The server's refusal of `repository`'s lease to a run or team that does not work on it (convex repoLeases.ts
 *  leaseWorkspace, "<who> cannot lease <repository>: ..."): no one this caller could wait behind holds it for them. */
export const leaseAccessRefused = (err: unknown, repository: string) => errorText(err).includes(` cannot lease ${repository}: `);

/** Every refusal convex repoLeases.ts throws as a plain Error, which the route relays as a 500 carrying only the
 *  message, so only the words tell it from a fault: the access refusals above, a run the caller cannot lease for, and
 *  (with no run) a repository none or several of the caller's teams work on (changesDeploy.ts deployTeamFor). */
export const leaseRefused = (err: unknown, repository: string) => {
  const text = errorText(err);
  return leaseAccessRefused(err, repository) || /No run \S+ you can lease a repository for\./.test(text)
    || text.includes(`None of your teams has ${repository} connected`) || text.includes(`More than one of your teams works on ${repository};`);
};

/** Whether a failed ask is the lease's answer, which asking again cannot change: one of its refusals, a missing route,
 *  or a 4xx (a token it does not take, arguments refused, access forbidden, no such route); 408 and 429 say "later".
 *  Anything else is asked again with the same token: a fault with no status (the network, a timeout) or a 5xx whatever
 *  it says, since Convex keeps finding new words for a call it did not run. A list of those words ended ct-111828's
 *  Merge 8th in line on "Selected isolate was not clean", the third new one in a day. */
export const leaseAnswered = (err: unknown, repository: string) => {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) return true;
  return leaseRefused(err, repository) || leaseRouteMissing(err);
};
/** How long to wait after `failed` asks in a row failed: the poll, doubling each time, never past ASK_AGAIN_MAX_MS. */
const askAgainIn = (pollMs: number, failed: number) => Math.min(pollMs * 2 ** Math.max(0, failed - 1), Math.max(pollMs, ASK_AGAIN_MAX_MS));
const errorText = (err: unknown) => { const e = err as { message?: string; code?: string; cause?: { code?: string } } | null; return [e?.message ?? String(err), e?.code, e?.cause?.code].filter(Boolean).join(" "); };

/** A span as a person reads it: seconds under a minute and a half, minutes past it. */
const span = (ms: number) => ms >= 90_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 1000)}s`;

/** A moment as the log of a run on any machine reads it. */
const clock = (ms: number) => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

/** `work`'s answer, or an error once `ms` has passed without one. The timer keeps the process alive: a holder waiting
 *  on a hung ask must hear that it hung. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${span(ms)}`)), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

/** Who holds a lease, as a person waiting on it reads it: what, on which machine. */
export const leaseHolder = (what: string) => `${what} on ${os.hostname()}`;

/** How long the Merge station waits in line before it hands the graph exit 4, apart from the work after it. */
export const LEASE_LINE_MS = 40 * 60_000;

/** How long the server keeps the place of a taker that stopped asking (convex repoLeases.ts, WAITER_KEEP_MS and PARK_MS). */
export const PLACE_KEPT_FOR = "fifteen minutes, or four hours while its --run is live";

/** The wait ran past its `waitMs` while still in line. With `keepPlace` the place is not given up: a taker that asks
 *  again with `token` while the server keeps the place (PLACE_KEPT_FOR) has it still; without, the taker has left the
 *  line. */
export class LeaseLineWait extends Error {
  constructor(readonly token: string, readonly place: string, waitedMs: number) {
    super(`still waiting for the lease after ${Math.round(waitedMs / 60_000)}m: ${place}`);
  }
}

/** The taker left the line because its `whileWaiting` said so (`why`): its place is given up, or parked (`kept`) when
 *  it asked to `keep` it and the server did. */
export class LeftLine extends Error {
  constructor(readonly why: string, readonly kept: KeptPlace | null = null) {
    super(`left the line: ${why}`);
  }
}

/** The place a wait that ran out kept in `file` (keepPlaceIn) for the taker's next run: its token, taken out of the
 *  file so that only this ask uses it. Undefined when none was kept. */
export function takeKeptPlace(file: string): string | undefined {
  const token = readKeptPlace(file);
  fs.rmSync(file, { force: true });
  return token;
}

/** The token kept in `file`, left there (placeFile.ts holds the file while its call waits). */
export function readKeptPlace(file: string): string | undefined {
  try { return fs.readFileSync(file, "utf-8").trim() || undefined; } catch { return undefined; /* none kept: a first ask */ }
}

/** Keep a place for the taker's next run (the Merge station's next visit, `cast repo lease --token-file`): a wait's
 *  that ran out, or a parked turn's. */
export const keepPlaceIn = (file: string, kept: { token: string } | null) => { if (kept) fs.writeFileSync(file, kept.token); };

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
const placeOf = (r: any) => `${r?.position ? `${ordinal(r.position)} in line ` : ""}behind ${r?.holder || "another holder"}`;

/** Take the repository's lease, waiting in line (`note`: a line left on the place, and on the lease once held, read by `cast repo leases`) (one line per new place or holder) while another holds it. */
/** `runId`: the flow run whose station holds it, whose workspace scopes the lease; without one `teamId` names the team,
 *  else the repository's team does.
 *  `signal`: stops the wait, leaving the line, and throws.
 *  `onDisk`: given the token just before the first ask, to keep where the taker's next run finds it. True says it is
 *  kept, and a stop then leaves the place in line for that run rather than giving it up.
 *  `stillKept`: whether that token is still there when the wait ends, by a stop or past its `waitMs`. Deleted since, no
 *  run is coming back for it, and the place, which would only hold up the line, is given up.
 *  `waitMs`: how long to wait in line before throwing LeaseLineWait, leaving the line, or with `keepPlace` keeping
 *  the place for a retake with its `token` (the Merge station runs again; `cast repo lease --wait` exits).
 *  `onLost`: told once each time the lease, once held, is found lost (another holds it, or no renewal for half the lease),
 *  with why in words a station can end on.
 *  `progress`: the holder's proof that it is doing something (land/stepProgress.ts), sent with each renewal. A holder
 *  whose step shows none for `stallMs` (or that the server says has stalled) is told why through `onStalled`, which stops
 *  the step and says whether it is gone; only then is the lease released to the line, and `onLost` follows. The line
 *  must never wait on a step that has stopped, nor deploy beside one that is still running.
 *  `whileWaiting`: asked after each answer that leaves the taker in line. `{ note }` replaces the note the next asks
 *  leave on the place (the server keeps the newest); `{ leave }` gives the place up (with `keep`, parks it) and throws LeftLine with its words.
 *  `renewLimitMs`: how long one renewal may take.
 *  `now` and `sleep` stand in for the clock and the waits between asks. */
export async function holdRepoLease(post: LeasePost, o: { repository: string; holder: string; note?: string; whileWaiting?: () => Promise<{ note: string } | { leave: string; keep?: boolean } | void>; runId?: string; teamId?: string; token?: string; onDisk?: (token: string) => boolean; stillKept?: () => boolean; keepPlace?: boolean; log: (line: string) => void; onLost?: (why: string) => void; onStalled?: (why: string) => Promise<boolean> | void; progress?: Pick<StepProgress, "sample" | "idle">; stallMs?: number; signal?: AbortSignal; waitMs?: number; pollMs?: number; renewMs?: number; renewLimitMs?: number; staleMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<RepoLease> {
  const now = o.now ?? Date.now;
  const pollMs = o.pollMs ?? POLL_MS;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const token = o.token || randomUUID();
  const started = now();
  const waitedOut = (place: string) => o.waitMs !== undefined && now() - started >= o.waitMs ? new LeaseLineWait(token, place, now() - started) : null;
  let note = o.note;
  const ask = (op: "take" | "renew" | "release" | "park", idle?: Idle, as = token) => post("/cli/repo-lease", { repository: o.repository, op, token: as, holder: o.holder, ...(note && op === "take" ? { note } : {}), ...(o.runId ? { run_id: o.runId } : {}), ...(o.teamId ? { team_id: o.teamId } : {}), ...(idle ? { idle_ms: idle.idleMs, doing: idle.doing } : {}) });
  // A signal that came during the take before this pause: an aborted signal fires no more abort events.
  const pause = (ms: number) => o.signal?.aborted ? Promise.resolve() : o.sleep ? o.sleep(ms) : new Promise<void>((res) => {
    const t = setTimeout(res, ms);
    o.signal?.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
  });
  // A park the server did not answer is asked again, backing off, PARK_ASKS times in all. One it refused or answered no
  // (a server with no park refuses the op; a holder that lost the lease has no turn to park) keeps no place.
  const parkTurn = async (): Promise<KeptPlace | null> => {
    for (let failed = 1; ; failed++) {
      try {
        const r = await ask("park");
        return r?.parked ? { token, until: Number(r.until) } : null;
      } catch (err) {
        if (leaseAnswered(err, o.repository) || failed >= PARK_ASKS) return null;
        await sleep(askAgainIn(pollMs, failed));
      }
    }
  };
  let told = "";
  let failed = 0;
  // Whether the server has (or, for a token kept from an earlier run, had) this taker in line.
  let inLine = !!o.token;
  let onDisk: boolean | null = null;
  for (;;) {
    if (o.signal?.aborted) {
      // Stopped before the first ask, a taker with a file has nothing of its own in line to give up: a token it was
      // given is an earlier run's place, still in that file.
      if (onDisk === false || !o.onDisk || o.stillKept?.() === false) await ask("release").catch(() => {});
      throw new Error(`stopped waiting for the lease on ${o.repository}`);
    }
    onDisk ??= o.onDisk?.(token) ?? false;
    // A post the lease did not answer is asked again with the same token, keeping the place: going on would deploy
    // beside a holder. A missing route (an older server), a 4xx or the lease's refusal ends the wait with the error.
    const r = await ask("take").catch((err) => {
      if (leaseAnswered(err, o.repository)) throw err;
      const said = `could not ask for the lease on ${o.repository} (${errorText(err).slice(0, 200)}); asking again`;
      if (said !== told) { told = said; o.log(said); }
      return null;
    });
    const out = r === null ? waitedOut(told) : r?.held ? null : waitedOut(placeOf(r));
    if (out) {
      if (!o.keepPlace || o.stillKept?.() === false) await ask("release").catch(() => {});
      throw out;
    }
    if (r === null) { await pause(askAgainIn(pollMs, ++failed)); continue; }
    failed = 0;
    if (r?.held) break;
    // Away past the server's keep window (a late retry, a machine asleep): the same token is a new place.
    if (r?.joined && inLine) o.log(`the server no longer had this place in line on ${o.repository} (without an ask it keeps one for ${PLACE_KEPT_FOR}), so it joined at the back`);
    inLine = true;
    const place = placeOf(r);
    if (place !== told) {
      told = place;
      const since = Math.max(0, Math.round((now() - Number(r?.since ?? now())) / 60_000));
      o.log(`waiting for the lease on ${o.repository}: ${place} (${since}m)`);
    }
    const said = await o.whileWaiting?.();
    if (said && "leave" in said) {
      const kept = said.keep ? await parkTurn() : null;
      if (!kept) await ask("release").catch(() => {});
      throw new LeftLine(said.leave, kept);
    }
    if (said) note = said.note;
    // Every ask is an HTTP action, and prod Convex is capped on them (ct-114283): only the two places nearest the lease
    // ask at the poll; further back asks at four polls, never past ASK_AGAIN_MAX_MS, so still three asks inside the
    // server's WAITER_STALE_MS.
    await pause(r?.position > 2 ? askAgainIn(pollMs, 3) : pollMs);
  }
  let lastHeld = now();
  let lost = false;
  const staleMs = o.staleMs ?? STALE_MS;
  const renewMs = o.renewMs ?? RENEW_MS;
  const renewLimitMs = o.renewLimitMs ?? RENEW_LIMIT_MS;
  // The longest this process went without running a renewal it was due (its timer fired late), since the lease was last
  // answered: a frozen machine's own word for why the server stopped hearing from it.
  let frozeMs = 0;
  let lastTick = now();
  let renewFault = "";
  let sampleFault = "";
  // The holder says it, with why: the station in the line it ends on, `cast repo lease` in its LOST line.
  const markLost = (why: string) => { if (!lost) { lost = true; o.onLost?.(why); } };
  const unheard = () => {
    const since = now() - lastHeld;
    const froze = frozeMs ? `, and this machine ran none of its renewals for ${span(frozeMs)} (asleep or frozen)` : "";
    return `the server last answered a renewal ${span(since)} ago, at ${clock(lastHeld)}${froze}`;
  };
  const takenBy = (r: any) => `${r?.holder && r.holder !== "nobody" ? `${r.holder} holds it` : "nobody holds it"}; ${unheard()}, and a lease not renewed for ten minutes goes to the next in line`;
  const stallMs = o.stallMs ?? STALL_MS;
  let stalled = false;
  // Given up for want of progress: the step is stopped first and the lease released only once it is gone, so the next
  // in line never deploys beside a step that was only starved and wakes. A step that cannot be stopped keeps the lease
  // until it lapses (renewals stop here), and the holder hears why.
  const stall = async (why: string) => {
    if (stalled) return;
    stalled = true;
    o.log(`stopping the step that holds the lease on ${o.repository}: ${why}`);
    const stopped = o.onStalled ? await Promise.resolve(o.onStalled(why)).catch(() => false) !== false : true;
    if (stopped) {
      o.log(`giving up the lease on ${o.repository}: ${why}`);
      await ask("release").catch(() => {});
    } else o.log(`the stalled step on ${o.repository} would not stop; its lease lapses on its own within ten minutes`);
    markLost(why);
  };
  const answer = (r: any) => {
    if (r?.stalled) void stall(String(r.stalled));
    if (r?.held) {
      lastHeld = now();
      frozeMs = 0;
      if (renewFault) { o.log(`renewed the lease on ${o.repository} again`); renewFault = ""; }
    } else markLost(r?.stalled ? `${r.stalled}, so this holder gives it up` : takenBy(r));
    return !!r?.held;
  };
  // One renewal, within its limit. An answer that says held is only as good as it is fresh: one read later than the
  // limit was given before this process stood still, and the lease may have gone since. A process that stood still
  // while it asked asks once more, so what decides is the server's word from after it woke.
  const askRenewal = async (idle?: Idle): Promise<any> => {
    for (let again = false; ; again = true) {
      const askedAt = now();
      const stoodStill = () => !again && now() - askedAt >= 2 * renewLimitMs;
      try {
        const r = await within(renewLimitMs, ask("renew", idle));
        const took = now() - askedAt;
        if (!r?.held || took <= renewLimitMs) return r;
        if (!stoodStill()) throw new Error(`its answer was read ${span(took)} after it was asked for`);
      } catch (err) {
        if (leaseAnswered(err, o.repository) || !stoodStill()) throw err;
      }
      noteFrozen(now() - askedAt);
    }
  };
  // A renewal the server did not answer: said once per kind of fault, and the lease counted lost once half of it has
  // passed unanswered, before the server can have given it away.
  const unanswered = (err: unknown) => {
    const fault = errorText(err).slice(0, 200);
    if (fault !== renewFault) { renewFault = fault; o.log(`could not renew the lease on ${o.repository} (${fault}) at ${clock(now())}; ${unheard()}`); }
    if (now() - lastHeld > staleMs) markLost(`no renewal has been answered: ${unheard()} (last fault: ${fault}, at ${clock(now())})`);
  };
  const words = (idle: Idle) => `${idle.doing || "the running step"} showed no progress (no output, no CPU, no process started or ended) for ${Math.round(idle.idleMs / 60_000)}m`;
  // This process stood still for `gap`: said now, while the step runs, since the server may already be counting the
  // lease down.
  const noteFrozen = (gap: number) => {
    lastTick = now();
    frozeMs = Math.max(frozeMs, gap);
    o.log(`this machine ran no renewal of the lease on ${o.repository} for ${span(gap)} until ${clock(now())} (asleep or frozen); ${unheard()}`);
  };
  // A renewal due a whole interval ago has not run. The timer finds it as it fires late, and a check that runs before
  // the late timer finds it first; each stop is said once.
  const checkFrozen = () => {
    const gap = now() - lastTick;
    if (gap >= 2 * renewMs) noteFrozen(gap);
  };
  const renewOnce = async () => {
    checkFrozen();
    lastTick = now();
    if (stalled) return;
    // A look that could not be read ends within its own limit and gives the step the benefit of the doubt
    // (stepProgress.ts), so it neither holds the renewal up nor counts as a stall, here or on the server.
    if (o.progress) await o.progress.sample().then(() => { sampleFault = ""; }, (err) => {
      const fault = errorText(err).slice(0, 200);
      if (fault !== sampleFault) { sampleFault = fault; o.log(`could not see whether the running step is moving (${fault}) at ${clock(now())}; renewing the lease on ${o.repository} without it`); }
    });
    const idle = o.progress?.idle();
    if (idle && idle.idleMs >= stallMs) return stall(words(idle));
    await askRenewal(idle).then(answer, unanswered);
  };
  const renew = setInterval(() => { void renewOnce(); }, renewMs);
  renew.unref?.();
  let requeueTo: string | null = null;
  // The new place goes in before the held lease goes out: asked after, an empty line would grant it at once, and the
  // taker would hold a lease nobody renews. A place the server granted anyway (no holder in front) is given back.
  const rejoin = async () => {
    if (!requeueTo) return;
    const fresh = randomUUID();
    const r = await ask("take", undefined, fresh).catch(() => null);
    if (r?.held) await ask("release", undefined, fresh).catch(() => {});
    else if (r) fs.writeFileSync(requeueTo, fresh);
  };
  // One ending however many ask for it (the station's own end and a signal that stops it): a park, or a release, which
  // also follows a park that kept no place, so the line never waits out a lease nobody holds. A release asked to
  // requeue takes its new place first.
  let ended: Promise<KeptPlace | null> | null = null;
  const end = (park: boolean) => (ended ??= (clearInterval(renew), (park ? parkTurn() : Promise.resolve(null)).then(async (kept) => {
    if (!kept) await rejoin().catch(() => {}).then(() => ask("release")).catch(() => {});
    return kept;
  })));
  return {
    // A renewal the server could not answer says nothing of another holder: asked again, backing off, until one fails
    // with half the lease gone since the last answer, when it may have lapsed. However old that answer is, the server
    // is asked before the lease counts as lost, and only its word lets the holder go on.
    assertHeld: async () => {
      checkFrozen();
      for (let failed = 1; ; failed++) {
        if (stalled || lost) return false;
        try { return answer(await askRenewal(o.progress?.idle())); }
        catch (err) {
          if (leaseAnswered(err, o.repository)) return false;
          unanswered(err);
          if (lost) return false;
          await sleep(askAgainIn(pollMs, failed));
        }
      }
    },
    retake: async (waitMs = 0) => {
      const until = now() + waitMs;
      for (let failed = 0; ;) {
        try {
          const r = await ask("take");
          failed = 0;
          if (r?.held) { lost = false; stalled = false; lastHeld = now(); frozeMs = 0; return true; }
        } catch (err) {
          if (leaseAnswered(err, o.repository)) return false;
          failed++; // the lease did not answer: try again within the wait
        }
        if (now() >= until) return false;
        await sleep(failed ? askAgainIn(pollMs, failed) : pollMs);
      }
    },
    requeue: (file) => { requeueTo = file; },
    release: () => end(false).then(() => {}),
    park: () => end(true),
  };
}
