// The daemon's host work ticks: jobs a machine runs for codecast because a person
// or a role marker put it to that work. Each module loads on its first tick, and
// on a machine not set up for the job the tick reads one config and returns.

import { readLocalConfig } from "./config/readLocalConfig.js";

export type HostWorkTickDeps = {
  siteUrl: () => string | null;
  token: () => string | null;
  deviceId: () => string;
  log: (line: string) => void;
  logError: (what: string, err: Error) => void;
};

export function startHostWorkTicks(deps: HostWorkTickDeps): void {
  const every = (ms: number, what: string, run: (opts: { siteUrl: string | null; token: string | null; deviceId: string; log: (line: string) => void }) => Promise<void>) => {
    setInterval(() => {
      void run({ siteUrl: deps.siteUrl(), token: deps.token(), deviceId: deps.deviceId(), log: deps.log })
        .catch((err) => deps.logError(`${what} tick failed`, err as Error));
    }, ms);
  };
  // Moments (learning-loop.md LL7): a machine that published a product's
  // extractors claims what is due and runs them in the product's checkout.
  every(60_000, "moments", async (opts) => (await import("./momentsHost.js")).daemonMomentsTick(opts));
  // The CI pool (ciPoolHost.ts): a host whose role marker puts it in a repository's CI pool watches main and claims
  // each new sha through a lease in codecast; anywhere else the tick reads one missing file and returns.
  every(30_000, "ci pool", async (opts) => (await import("./ciPoolHost.js")).daemonCiPoolTick(opts));
  // Agent reviews (agentReviewsHost.ts): a machine a person set to run reviews
  // claims queued ones into its free slots and runs each in the dry-run harness.
  every(30_000, "reviews", async (opts) => (await import("./agentReviewsHost.js")).daemonReviewsTick(opts));
  // Pull requests shepherded without the GitHub App (watchedPrPoll.ts): a machine that turned `shepherd_polling` on
  // reads them through gh. The setting is read before the import, so a machine that never turned it on loads nothing.
  every(60_000, "watched pull requests", async (opts) => {
    if (readLocalConfig()?.shepherd_polling !== true) return;
    await (await import("./watchedPrPoll.js")).watchedPrTick(opts);
  });
}
