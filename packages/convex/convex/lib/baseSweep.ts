// The base-branch sweep's pure parts: the push it answers to and the shared
// clock it runs on. A leaf, so prShepherd (which refreshes) and prBaseSweep
// (which lists the PRs) both load it without importing each other at load.
import { v } from "convex/values";

/**
 * The push a base-branch sweep answers to. A busy repository pushes to main
 * several times a minute (littlebird, 2026-11-24: ~9 push webhooks a minute,
 * most under 30s apart), and each sweep re-reads every open PR aimed at it and
 * rewrites its ~110 KB row because `behind_by` moved: 450 MB an hour of writes
 * that tripped the deployment's write limit and refused message deliveries, and
 * two GitHub calls per PR that ran the installation out of its rate limit. A
 * sweep whose push is no longer the branch head stands down, since the newer
 * push scheduled a sweep of its own.
 */
export type SweepBase = { branch: string; sha: string };
export const sweepBaseValidator = v.object({ branch: v.string(), sha: v.string() });

/**
 * Base-push sweeps run on a shared clock. Every push inside one window
 * schedules its sweep for the window's end, and there all but the sweep for
 * the branch's head stand down, so a branch is swept at most once a window
 * however often it is pushed. A fixed delay only merged pushes that landed
 * within it: littlebird's main, pushed every minute or two, still ran ~72
 * full sweeps an hour (2026-12-02: 6,900 of 8,900 merge state reads, two
 * GitHub calls each), which kept its installation out of its 5,000 an hour
 * rate limit and failed PR file syncs with it.
 */
export const BASE_SWEEP_WINDOW_MS = 10 * 60 * 1000;

/** The first window end at least `minDelayMs` from `now`. Pure. Scheduled with runAt, so every push in a window
 *  names the same instant; a runAfter of the difference drifts by however late the scheduler reads its clock. */
export function baseSweepAt(now: number, minDelayMs: number): number {
  return Math.ceil((now + minDelayMs) / BASE_SWEEP_WINDOW_MS) * BASE_SWEEP_WINDOW_MS;
}
