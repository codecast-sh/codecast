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
