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
export function cardProblem(machines: readonly MachineLook[] | undefined, now: number): { problem?: WatchProblem; device_id?: string; at?: number } {
  const list = machines ?? [];
  if (list.some((m) => !m.problem && now - m.at <= LOOK_STALE_MS)) return {};
  const worst = list.filter((m) => m.problem).sort((a, b) => b.at - a.at)[0];
  return worst ? { problem: worst.problem, at: worst.at, ...(worst.device_id ? { device_id: worst.device_id } : {}) } : {};
}

/** Is this machine's own look due to be written down? Its first is, at once (it may be the clean one that lifts another's problem), then once its last is old. */
export const lookDue = (machines: readonly MachineLook[] | undefined, device: string, now: number): boolean => {
  const mine = (machines ?? []).find((m) => m.device_id === device);
  return !mine || now - mine.at >= LOOK_REFRESH_MS;
};

export type GhLook = { repository: string; problem?: WatchProblem };

/**
 * What a machine's gh comes to after its reports: signed out (a look says so), or no access to the repositories whose
 * looks said so. A look that got an answer from GitHub (a clean one, a pull request gone, a repository it can read
 * with no such pull request) proves gh is signed in and lifts "signed out", and lifts the repository's own "no
 * access" too unless it is the one that said so. A rate limit says nothing of who gh is. Only repositories in `open`
 * are kept. The same state is written again, with a new time, only when a look of this call supports it and the last
 * is old, or when this call wrote a problem on a card (`told`): the mark there and the fix on the devices page grow old
 * together, or the mark would lead to a page with nothing to fix. So a machine that stopped polling cannot hold "signed out" for good and a poll that changes nothing writes nothing.
 */
export function ghAfter(prev: GhWatch | undefined | null, looks: readonly GhLook[], now: number, open: ReadonlySet<string>, told = false): { next: GhWatch | undefined; write: boolean } {
  const answered = looks.some((l) => l.problem !== "signed_out" && l.problem !== "rate_limited");
  const signedLook = looks.some((l) => l.problem === "signed_out");
  const signed = signedLook || (prev?.problem === "signed_out" && !answered);
  const repos = new Set(prev?.problem === "no_access" ? prev.repos ?? [] : []);
  for (const look of looks) {
    if (look.problem === "no_access") repos.add(look.repository);
    else if (look.problem !== "signed_out" && look.problem !== "rate_limited") repos.delete(look.repository);
  }
  const list = [...repos].filter((r) => open.has(r)).sort().slice(0, 5);
  const shape = signed ? { problem: "signed_out" as const } : list.length ? { problem: "no_access" as const, repos: list } : null;
  if (!shape) return { next: undefined, write: !!prev };
  const same = prev?.problem === shape.problem && JSON.stringify(prev.repos ?? []) === JSON.stringify(shape.repos ?? []);
  if (same) {
    const supported = signed ? signedLook : looks.some((l) => l.problem === "no_access" && list.includes(l.repository));
    if (!supported || (!told && now - prev!.at < LOOK_REFRESH_MS)) return { next: prev!, write: false };
  }
  return { next: { ...shape, at: now }, write: true };
}
