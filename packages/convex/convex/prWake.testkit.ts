// Tests of the shepherd wake: a scheduler that remembers what was asked and when it is due, and a way to let
// the scheduled wakes run, in order, at their own time. An event stores its reason and waits a moment
// (lib/prWakeRetry BATCH_FIRST_WAIT_MS), so a test that wants the message runs what was scheduled.

import { setSystemTime } from "bun:test";
import { getFunctionName } from "convex/server";
import { handBack, wake } from "./prShepherd";

export type Scheduled = { delay: number; due: number; reference: unknown; args: any };

/** A scheduler for a fake ctx: every call is pushed on `scheduled`, due at the clock now plus its delay. */
export function recordingScheduler(scheduled: Scheduled[]) {
  return {
    async runAfter(delay: number, reference: unknown, args: any) {
      scheduled.push({ delay, due: Date.now() + delay, reference, args });
    },
    async runAt() {},
    async cancel() {},
  };
}

const isWake = (s: Scheduled) => {
  try { return getFunctionName(s.reference as any) === "prShepherd:wake"; } catch { return false; }
};

const isHandBack = (s: Scheduled) => {
  try { return getFunctionName(s.reference as any) === "prShepherd:handBack"; } catch { return false; }
};

/** Run the give-backs a trigger's write scheduled (lib/agentTaskRows followShepherdTrigger), as the scheduler does the moment after. */
export async function flushHandBacks(ctx: any, scheduled: Scheduled[]): Promise<number> {
  let ran = 0;
  for (let at = scheduled.findIndex(isHandBack); at >= 0; at = scheduled.findIndex(isHandBack)) {
    const [item] = scheduled.splice(at, 1);
    await (handBack as any)._handler(ctx, item.args);
    ran++;
  }
  return ran;
}

/** Run the next scheduled wake at its own time. Undefined when none is left. */
export async function stepWake(ctx: any, scheduled: Scheduled[]): Promise<{ woken: boolean; reason?: string } | undefined> {
  await flushHandBacks(ctx, scheduled);
  const at = scheduled.findIndex(isWake);
  if (at < 0) return undefined;
  const next = scheduled.reduce((best, s, i) => (isWake(s) && s.due < scheduled[best].due ? i : best), at);
  const [item] = scheduled.splice(next, 1);
  if (item.due > Date.now()) setSystemTime(item.due);
  return (await (wake as any)._handler(ctx, item.args)) as { woken: boolean; reason?: string };
}

/** Let every scheduled wake run, each at its own time, until none is left or `max` have run. Returns each answer. */
export async function settleWakes(ctx: any, scheduled: Scheduled[], max = 100) {
  const answers: Array<{ woken: boolean; reason?: string }> = [];
  for (let i = 0; i < max; i++) {
    const answer = await stepWake(ctx, scheduled);
    if (!answer) break;
    answers.push(answer);
  }
  return answers;
}
