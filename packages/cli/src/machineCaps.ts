/**
 * The machine-wide caps this CLI enforces itself, one way to read each:
 * the environment variable wins (one shell), then `<key>.per_machine` in
 * config.json (`cast config <key>.per_machine <n>`, this machine), then the
 * default. Subagent workers are capped too, but by the server
 * (shared/contracts/subagentFleet.ts), from the same config shape.
 */

import * as os from "node:os";
import { readLocalConfig } from "./config/readLocalConfig.js";

/**
 * Typecheck watchers are admitted by memory (watcherMemory.ts): their sizes
 * run from under 100 MB to over 6 GB, so a count says little. The count stays
 * as a backstop, and as the knob for a machine that wants fewer.
 */
export const CHECK_WATCHERS_BACKSTOP = 16;

/** Checked worktrees a machine holds at once by default: one per 16 GB, since one checked codecast worktree alone holds
 *  about 15 GB of typecheck watchers, and never none. */
export const worktreesFor = (totalBytes: number): number => Math.max(1, Math.floor(totalBytes / 1024 ** 3 / 16));

export const MACHINE_CAPS = {
  check: { env: "CAST_CHECK_MAX_WATCHERS", fallback: CHECK_WATCHERS_BACKSTOP, what: "typecheck watchers" },
  interactive_jobs: { env: "CAST_INTERACTIVE_JOBS_MAX", fallback: 8, what: "commands run as Interactive jobs" },
  // Named slots (machineSlot.ts), taken by a flow station's machine_slot= or `cast slot run --name`. Two Local CI
  // runs side by side already fill a laptop.
  local_ci: { env: "CAST_LOCAL_CI_MAX", fallback: 2, what: "Local CI runs", slot: true },
  // Work in a worktree of its own that typechecks and tests there (/implement, orchestrate's hands): `cast slot run
  // --name worktree -- <cmd>`.
  worktree: { env: "CAST_WORKTREE_MAX", fallback: worktreesFor(os.totalmem()), what: "worktrees at work", slot: true },
  // A worktree being made: its checkout and its setup install, one place spanning both (workspace/lifecycle.ts). Tens of
  // thousands of small writes each, so two at once fill a 3,000 to 5,000 IOPS volume (Dec 14: six at once on the Linux
  // agent host, and the eval Mac mini's daemon froze for 6 to 24 s on its own renames).
  materialize: { env: "CAST_MATERIALIZE_MAX", fallback: 2, what: "worktree checkouts and installs", slot: true },
  // A change run's check round (its typecheck, Local CI and review, side by side): one place from the round's start
  // until only the review is left. The run holds none while its session fixes findings, while it lands, or at a person's
  // answer. 0 is an answer here: the machine takes no change runs, and the server refuses one placed on it.
  change_checks: { env: "CAST_CHANGE_CHECKS_MAX", fallback: worktreesFor(os.totalmem()), what: "check rounds of change runs", slot: true, min: 0 },
} as const;

export type MachineCapKey = keyof typeof MACHINE_CAPS;

/** The caps that are named slots: a flow station's machine_slot= and `cast slot run --name` take a place in one. */
export const MACHINE_SLOTS = (Object.keys(MACHINE_CAPS) as MachineCapKey[]).filter((k) => "slot" in MACHINE_CAPS[k]);

/** The smallest number a cap takes: 1, unless its own `min` says that none is an answer. */
export const capFloor = (key: MachineCapKey): number => (MACHINE_CAPS[key] as { min?: number }).min ?? 1;

const wholeFrom = (floor: number) => (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? parseInt(v, 10) : NaN;
  return Number.isInteger(n) && n >= floor ? n : null;
};

export function machineCap(key: MachineCapKey, env: NodeJS.ProcessEnv = process.env): number {
  const cap = MACHINE_CAPS[key];
  const read = wholeFrom(capFloor(key));
  return read(env[cap.env]) ?? read(readLocalConfig()?.[key]?.per_machine) ?? cap.fallback;
}

/** The slot of change runs' check rounds: a run waits for its place in it however long that takes (workflow/roundPlace.ts). */
export const ROUND_SLOT = "change_checks" satisfies MachineCapKey;
