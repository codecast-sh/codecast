// What a station's hand that is not live says for itself: it finished, or the daemon parked it while it waits.
import { isHibernated } from "@codecast/shared/contracts";

/** A hand that finished: it reads done, or it pinned done and files dormant only because something it holds (a
 *  routine run, a blocked task) keeps it parked (classifyWorkState's doneRest). */
export function handFinished(row: any): boolean {
  return row?.work_state === "done" || (row?.work_state === "dormant" && row?.thread_state_status === "done");
}

/** A hand the daemon parked (hibernation.ts: an Agent SDK host idle 15 minutes) while it waits on its own dormant pin:
 *  asleep, and the wake it named resumes it. Its row's work state is the server's read of a stopped process (done,
 *  needs_input or dormant) and is no answer; its pin is the hand's own word. Read as finished, two drivers waiting on
 *  a person's card closed their station with no outcome and the runs ended Not merged while the cards were open; read
 *  as dead on a resumed run, one is killed and a second started beside its open card (ct-114963, ct-115904, ct-116130).
 *  A person's reply clears that pin at once, and the daemon takes up to a minute and a half to bring the hand back, so
 *  the runner holds a hand it found asleep until it reads awake. `pin` is the pin's status when just read, else the row's own. */
export function asleepOnItsWait(row: any, pin: unknown = row?.thread_state_status): boolean {
  return isHibernated(row) && !row?.is_killed && pin === "dormant";
}

// The watchdog revives a hand that died mid-work on its first pass after a
// reboot, five minutes apart and three a pass, station hands first.
const REVIVE_GRACE_MS = 20 * 60_000;

/** Whether a hand that died with the last runner comes back (live, done, or asleep on its wait) within the grace. */
export async function revivedInTime(readRow: () => Promise<any>, opts: { reviveGraceMs?: number; pollIntervalMs?: number }): Promise<boolean> {
  const until = Date.now() + (opts.reviveGraceMs ?? REVIVE_GRACE_MS);
  const pollInterval = opts.pollIntervalMs ?? 10_000;
  while (Date.now() < until) {
    await new Promise(r => setTimeout(r, pollInterval));
    const row = await readRow();
    if (row?.is_killed) return false;
    if (row?.is_live || handFinished(row) || asleepOnItsWait(row)) return true;
  }
  return false;
}

// How long a dormant hand reads stopped before it is woken: past a resume in progress and the watchdog's own pass.
const DEAD_WAIT_CONFIRM_MS = 5 * 60_000;

/** What a hand whose process died during its own dormant wait is sent: any message brings a stopped session back. */
export const DEAD_WAIT_WAKE = "The process this session runs in stopped while you were waiting, and any background command, monitor or subagent you had started ended with it. Check whether the wake your pin names can still come. If it was work inside this session, start it again; if it is a person's answer or another outside event, pin `cast state --status dormant` again naming it. Then go on with your brief.";

/** What DeadWait asks of the runner: send the wake, say whether it is still queued, and stop the hand. */
export type DeadWaitActions = { wake(): Promise<unknown>; stillQueued(sentAt: number): Promise<boolean>; kill(): Promise<unknown> };

/**
 * A dormant hand whose process died. A wake it had armed inside that process, such as a command it left in the
 * background, died too, and nothing else brings back a hand an SDK host ran, so its station waited out its 48 h limit.
 * The runner wakes it once, and one not back within the revive grace is not coming. A daemon gone silent reads the
 * same (trustedAgentStatus calls its rows stopped): then the wake is still queued, and the wait goes on to the hand's
 * cap as for any dark row. Timed on performance.now(), which stops while the machine sleeps.
 */
export class DeadWait {
  private since: number | null = null;
  private woken: { at: number; sentAt: number } | null = null;
  constructor(private readonly act: DeadWaitActions, private readonly graceMs = REVIVE_GRACE_MS) {}

  /** The hand reads live, or asleep on its wait. */
  back(): void {
    this.since = this.woken = null;
  }

  /** A poll that reads the hand not live: true once it is gone for good. `dormant`: it was held on its own dormant pin. */
  async gone(row: any, dormant: boolean): Promise<boolean> {
    if (this.woken) {
      if (performance.now() - this.woken.at < this.graceMs || await this.act.stillQueued(this.woken.sentAt)) return false;
      await this.act.kill();
      return true;
    }
    if (!dormant || row?.agent_status !== "stopped") {
      this.since = null;
      return false;
    }
    this.since ??= performance.now();
    if (performance.now() - this.since < DEAD_WAIT_CONFIRM_MS) return false;
    this.woken = { at: performance.now(), sentAt: Date.now() };
    await this.act.wake();
    return false;
  }
}
