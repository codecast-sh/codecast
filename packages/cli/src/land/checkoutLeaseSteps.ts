import type { ChildProcess } from "../proc.js";
import type { RepoLease } from "./repoLease.js";
import { onStepSignal, stepGroups, stopThenRelease } from "./stepGroups.js";

type Log = (line: string) => void;
export type CheckoutLease = Pick<RepoLease, "release" | "assertHeld">;
export type TakeCheckoutLease = (log: Log, onLost: (why: string) => void) => Promise<CheckoutLease>;

/** The leased part of checkout shipping. Loss owns the whole stop operation,
 * including escalation after the shell closed, before anything releases. */
export async function checkoutLeaseSteps(dir: string, take: TakeCheckoutLease, log: Log, graceMs?: number) {
  const groups = stepGroups();
  const watch = groups.watch(dir, graceMs);
  let lost = "";
  let cleanup: Promise<boolean> | undefined;
  let ended: Promise<void> | undefined;
  const lose = (why: string) => {
    lost = `The repository lease was lost (${why}).`;
    cleanup ??= watch.onLost(why);
  };
  const lease = await take(log, lose);
  return {
    lost: () => lost,
    async held() {
      if (!lost && !await lease.assertHeld() && !lost) lose("ownership could not be confirmed");
      return !lost;
    },
    async run<R>(name: string, go: (env: Record<string, string>, onChild: (child: ChildProcess) => void) => Promise<R>, unlock: () => void): Promise<R> {
      let ending: Promise<void> | undefined;
      const off = onStepSignal(process, code => {
        ending = stopThenRelease(groups.stopSteps, lease.release, log).finally(() => {
          unlock();
          process.exit(code);
        });
      }, true);
      try { return await watch.run(name, go); }
      finally {
        // TERM may close the shell successfully before its worker is gone.
        if (ending) await ending;
        off();
      }
    },
    release(): Promise<void> {
      return ended ??= (async () => {
        if (!cleanup || await cleanup) await lease.release();
        else log("A deploy group could not be stopped. The lease stays held until it lapses.");
      })();
    },
  };
}
