// A claim is an exclusive lease on one daemon command, held by one process on
// one device.
//
// Two daemons can share a device: a launchd instance and a self spawned one, or
// the old and new process during an upgrade. Both poll the same user scoped
// queue, so before this both executed every command. A resume ran twice, a kill
// raced a resume. The claim makes the first writer the only executor.
//
// The lease is scoped to a DEVICE, and that scope is load bearing. Many
// commands are inserted with no target device on purpose, so that every machine
// on the account runs them: kill_session sweeps each device for its own panes
// (deferring to one owner left owner mismatched panes unkillable everywhere),
// and an admin restart or a desktop update is one row per user meant for the
// whole fleet. A user scoped lease would hand each of those to whichever daemon
// answered first and hide it from the rest. So a hold by another device is a
// grant: only two daemons on the SAME device contend, which is the split brain
// this exists to stop.
//
// Convex mutations are serializable, so "first writer wins" needs no extra
// machinery. The lease exists only because a claimer can die holding it.

/** How long a claim holds. Longer than the slowest command this executes (a
 *  cold resume with its readiness poll), so a live claimer is never overtaken
 *  mid-flight. Shorter than the 5 minute command TTL, so a claimer that crashed
 *  strands its command for at most two minutes. */
export const CLAIM_GRACE_MS = 120_000;

export interface ClaimableCommand {
  command?: string;
  target_device_id?: string;
  executed_at?: number;
  claimed_by?: string;
  claimed_at?: number;
  claimed_device?: string;
}

/** Commands that start one piece of work which must run exactly once, on any one
 *  machine. An untargeted run_workflow (the line's sweep starts a run on no
 *  device in particular) broadcast to every machine, and each machine's lease
 *  granted it: the laptop and the cloud host both ran the same run, both wrote
 *  its stations, and the loser's stale timeout failed the winner's live run
 *  (ct-57972, 2026-10-13). For these, a hold anywhere is a hold. */
export const EXCLUSIVE_COMMANDS: ReadonlySet<string> = new Set(["run_workflow"]);

/** Who is asking. The boot id names the process, the device names the machine.
 *  Either can be missing during a rollout, and both missing values fail toward
 *  the old behaviour: an unknown boot id sees and claims everything, an unknown
 *  device contends with every holder rather than none. */
export interface Claimer {
  bootId: string;
  deviceId?: string;
}

/** These two are the only answers that mean another daemon owns the work, so
 *  they are the only ones a caller may skip on. The mutation also answers
 *  unauthorized and not_found; those are server side problems, and a daemon
 *  that skipped on them would drop the command instead of failing open. */
export type ClaimDecision = "grant" | "already_executed" | "held_by_other";

/** Does this claimer get to run the command? Re-claiming your own live hold is
 *  granted, so a retry after a dropped response is not a deadlock. */
export function decideCommandClaim(row: ClaimableCommand, claimer: Claimer, now: number): ClaimDecision {
  if (row.executed_at !== undefined) return "already_executed";
  if (!row.claimed_by || row.claimed_by === claimer.bootId) return "grant";
  // A hold from another machine says nothing about this one. Both sides of the
  // comparison have to be known: a hold written before the device rode along
  // has no device, and treating that as "elsewhere" would drop the lease for
  // the two minutes it takes such rows to age out.
  if (row.claimed_device && claimer.deviceId && row.claimed_device !== claimer.deviceId && !EXCLUSIVE_COMMANDS.has(row.command ?? "")) return "grant";
  if (now - (row.claimed_at ?? 0) >= CLAIM_GRACE_MS) return "grant";
  return "held_by_other";
}

/** Should this command still be offered to a daemon? A held command is hidden
 *  from the other daemons ON ITS DEVICE until the lease lapses.
 *
 *  An undefined bootId is a daemon too old to claim: it sees everything, which
 *  is the same shape that keeps the device_id filter safe during a rollout. */
export function commandVisibleToClaimer(
  row: ClaimableCommand,
  bootId: string | undefined,
  deviceId: string | undefined,
  now: number,
): boolean {
  if (bootId === undefined) return true;
  return decideCommandClaim(row, { bootId, deviceId }, now) !== "held_by_other";
}

/** May this claimer drop its own hold? Only the holder can, so a stale release
 *  from a process that already lost the lease cannot free a live one. */
export function canReleaseCommandClaim(row: ClaimableCommand, claimer: Claimer): boolean {
  return row.executed_at === undefined && !!row.claimed_by && row.claimed_by === claimer.bootId;
}

/** A device's own hold on a broadcast command (the daemon_command_claims row). */
export interface DeviceClaim {
  boot_id: string;
  claimed_at: number;
}

/** Does this claim live in a per-device row rather than on the command row?
 *  Only for a broadcast that every machine runs, and only when the claimer
 *  names its device. A targeted command has one machine claiming it, and an
 *  exclusive one needs a hold anywhere to be a hold, so both keep the row. */
export function usesDeviceClaim(row: ClaimableCommand, claimer: { deviceId?: string }): boolean {
  return row.target_device_id === undefined && !EXCLUSIVE_COMMANDS.has(row.command ?? "") && !!claimer.deviceId;
}

/** The claim decision for a broadcast held in per-device rows. The command row
 *  still answers for execution and for a hold written on it before the rows
 *  existed (or by a daemon that does not name its device); the device row
 *  answers for the daemons sharing this machine. */
export function decideDeviceClaim(
  row: ClaimableCommand,
  deviceClaim: DeviceClaim | null | undefined,
  claimer: Claimer,
  now: number,
): ClaimDecision {
  const onRow = decideCommandClaim(row, claimer, now);
  if (onRow !== "grant" || !deviceClaim) return onRow;
  return decideCommandClaim(
    { command: row.command, claimed_by: deviceClaim.boot_id, claimed_at: deviceClaim.claimed_at, claimed_device: claimer.deviceId },
    claimer,
    now,
  );
}
