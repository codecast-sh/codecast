// A rollback's wait for the deploy it queued behind (deploys.md DP19, waits_for): runDeployStep's Send runs the
// rollback's command only once that deploy can no longer push a commit (deployCannotPush).
import { deployCannotPush } from "@codecast/shared/contracts/lineDeploy";
import type { DeployRead } from "./lineDeploy.js";

/**
 * How often a rollback's Send reads the deploy it waits for, and how long it waits. The wait and the rollback command
 * share the Send station's 90 minutes (line-deploy.cast), so the wait takes at most a third and the command keeps the
 * hour a send gets. Only a Send or Roll out running holds a rollback: the pause cancels a deploy in its Gate.
 */
export const WAIT_FOR_DEPLOY_POLL_MS = 15_000;
export const WAIT_FOR_DEPLOY_MAX_MS = 30 * 60 * 1000;

/** Re-exported for the CLI's callers and tests. */
export const cannotPush = deployCannotPush;

/** Wait until a deploy can no longer push (deployCannotPush), at most WAIT_FOR_DEPLOY_MAX_MS. */
export async function waitForDeployEnd(opts: { deploy: string; read: DeployRead; say: (line: string) => void; sleep?: (ms: number) => Promise<void>; now?: () => number }): Promise<{ ok: true } | { ok: false; why: string }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const started = now();
  let said = false;
  for (;;) {
    const other = await opts.read(opts.deploy).catch(() => undefined);
    if (other !== undefined && deployCannotPush(other)) return { ok: true };
    if (now() - started >= WAIT_FOR_DEPLOY_MAX_MS) return { ok: false, why: `${opts.deploy} was still sending or rolling out after ${Math.round(WAIT_FOR_DEPLOY_MAX_MS / 60_000)} minutes; this rollback did not run, so ask for it again once ${opts.deploy} ends` };
    if (!said) { opts.say(`waiting for ${opts.deploy} to finish going out before this rollback runs`); said = true; }
    await sleep(WAIT_FOR_DEPLOY_POLL_MS);
  }
}
