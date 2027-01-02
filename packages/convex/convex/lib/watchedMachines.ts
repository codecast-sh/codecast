// A person may watch one pull request from several machines, and each says what it sees: one may be signed out while
// another reads well. The row keeps the last look of each (up to five) and the card says what they add up to:
// a machine that looked cleanly in the last half hour means the pull request is being watched, whatever another says;
// only when none did is the newest problem the card's. A machine with a problem is not waited for: it shows at once.
// docs/architecture/pull-requests.md S7.

import { LOOK_STALE_MS, LOOK_REFRESH_MS, type GhWatch, type WatchProblem } from "@codecast/shared/contracts/watchedPr";

export type MachineLook = { device_id: string; at: number; problem?: WatchProblem };

/** Machines remembered on one row. */
export const MACHINES_KEPT = 5;

/** The list with this machine's look in its place: the newest kept. An unknown machine (an older cli sends none) is one, named "". */
export function withLook(machines: readonly MachineLook[] | undefined, device: string, at: number, problem?: WatchProblem): MachineLook[] {
  const rest = (machines ?? []).filter((m) => m.device_id !== device);
  return [...rest, { device_id: device, at, ...(problem ? { problem } : {}) }].sort((a, b) => b.at - a.at).slice(0, MACHINES_KEPT);
}

/** What the card says: no problem while any machine looked cleanly lately, else the newest machine's problem and which it is. */
export function cardProblem(machines: readonly MachineLook[] | undefined, now: number): { problem?: WatchProblem; device_id?: string } {
  const list = machines ?? [];
  if (list.some((m) => !m.problem && now - m.at <= LOOK_STALE_MS)) return {};
  const worst = list.filter((m) => m.problem).sort((a, b) => b.at - a.at)[0];
  return worst ? { problem: worst.problem, ...(worst.device_id ? { device_id: worst.device_id } : {}) } : {};
}

/** Is this machine's own look due to be written down? Its first is, at once (it may be the clean one that lifts another's problem), then once its last is old. */
export const lookDue = (machines: readonly MachineLook[] | undefined, device: string, now: number): boolean => {
  const mine = (machines ?? []).find((m) => m.device_id === device);
  return !mine || now - mine.at >= LOOK_REFRESH_MS;
};

export type GhLook = { repository: string; problem?: WatchProblem };

/**
 * What a machine's gh comes to after its reports: signed out (any look says so, and only a clean one lifts it), or no
 * access to the repositories whose looks said so (a clean look of one lifts that one). Rate limits and a pull request
 * gh cannot find say nothing of who gh is. The same state is returned as it stood, with its time, until a quiet look is
 * due to be written again, so nothing is written for a poll that changes nothing.
 */
export function ghAfter(prev: GhWatch | undefined | null, looks: readonly GhLook[], now: number): { next: GhWatch | undefined; write: boolean } {
  let signed = prev?.problem === "signed_out";
  const repos = new Set(prev?.problem === "no_access" ? prev.repos ?? [] : []);
  for (const look of looks) {
    if (look.problem === "signed_out") signed = true;
    else if (look.problem === "no_access") repos.add(look.repository);
    else if (!look.problem) { signed = false; repos.delete(look.repository); }
  }
  const list = [...repos].sort().slice(0, 5);
  const shape = signed ? { problem: "signed_out" as const } : list.length ? { problem: "no_access" as const, repos: list } : null;
  if (!shape) return { next: undefined, write: !!prev };
  const same = prev?.problem === shape.problem && JSON.stringify(prev.repos ?? []) === JSON.stringify(shape.repos ?? []);
  // While it lasts it is written again once in a while: a machine that stops polling must not stay signed out for good.
  if (same && now - prev!.at < LOOK_REFRESH_MS) return { next: prev!, write: false };
  return { next: { ...shape, at: now }, write: true };
}
