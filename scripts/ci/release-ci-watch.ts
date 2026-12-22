// A CLI release's cut runs while CI runs on its commit (scripts/cli-release-codecast.ts): the server sends it at merge,
// before the pool has a verdict. A red verdict stops the cut at once rather than after it, since one send runs at a time
// and a doomed cut on a loaded Mac would hold the next good release for minutes (ct-112573). The driver stops it with
// the CLI's endStation, which ends the cut's process group and every group its steps moved into.

import type { VerdictRow } from "./release-ci-verdict";

export type Chain = { state: "green" | "red" | "waiting"; row: VerdictRow | null };

/**
 * Await `work`, reading CI every `pollMs` while it runs. On red, `stop` it and return that read once the work has
 * settled. A read that fails is skipped: the verdict wait after the work reads again.
 */
export async function untilRed<T>(work: Promise<T>, read: () => Promise<Chain>, stop: () => Promise<void>, pollMs: number): Promise<{ done: T } | { red: Chain }> {
  let settled = false;
  const done = work.finally(() => { settled = true; });
  for (;;) {
    await Promise.race([done.catch(() => {}), Bun.sleep(pollMs)]);
    if (settled) return { done: await done };
    const c = await read().catch(() => null);
    if (c?.state === "red") {
      await stop();
      await done.catch(() => {});
      return { red: c };
    }
  }
}
