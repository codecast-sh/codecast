// A rollback's wait for the deploy it queued behind (deploys.md DP19, waits_for): runDeployStep's Send runs the
// rollback's command only once that deploy can no longer push a commit.
import type { DeployRead } from "./lineDeploy.js";

/**
 * How often a rollback's Send reads the deploy it waits for, and how long it waits: well inside the Send station's
 * 90 minutes (line-deploy.cast), so the station fails with this reason rather than a timeout, with time left over.
 */
export const WAIT_FOR_DEPLOY_POLL_MS = 15_000;
export const WAIT_FOR_DEPLOY_MAX_MS = 75 * 60 * 1000;

/** The steps of a deploy that can push a commit out: once none can run again, the deploy cannot overtake a rollback. */
const PUSHING_STEPS = new Set(["send", "gate", "rollout"]);

/**
 * Whether a deploy can no longer push: none of its pushing steps is running, and either it is closed (live, failed,
 * cancelled, or gone) or its Roll out has finished. Its Live and Finish may still run; they push nothing. A step the
 * runner has not started stays pending, and a cancelled run starts none, so a deploy cancelled before its Send began
 * reads as done at once.
 */
export function cannotPush(d: { status?: string; steps?: Array<{ id: string; status: string }> } | null): boolean {
  if (!d) return true;
  const steps = d.steps ?? [];
  if (steps.some((s) => PUSHING_STEPS.has(s.id) && s.status === "running")) return false;
  if (d.status !== "requested" && d.status !== "running") return true;
  return steps.some((s) => s.id === "rollout" && (s.status === "completed" || s.status === "failed"));
}

/** Wait until a deploy can no longer push (cannotPush), at most WAIT_FOR_DEPLOY_MAX_MS. */
export async function waitForDeployEnd(opts: { deploy: string; read: DeployRead; say: (line: string) => void; sleep?: (ms: number) => Promise<void>; now?: () => number }): Promise<{ ok: true } | { ok: false; why: string }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const started = now();
  let said = false;
  for (;;) {
    const other = await opts.read(opts.deploy).catch(() => undefined);
    if (other !== undefined && cannotPush(other)) return { ok: true };
    if (now() - started >= WAIT_FOR_DEPLOY_MAX_MS) return { ok: false, why: `${opts.deploy} could still push a commit after ${Math.round(WAIT_FOR_DEPLOY_MAX_MS / 60_000)} minutes; this rollback did not run, so ask for it again once ${opts.deploy} ends` };
    if (!said) { opts.say(`waiting for ${opts.deploy} to finish going out before this rollback runs`); said = true; }
    await sleep(WAIT_FOR_DEPLOY_POLL_MS);
  }
}
