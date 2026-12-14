// Which Claude account a launch runs on when the account it would land on is
// spent. Pure: ccAccounts.launchAccountPrefix gathers the machine's profiles,
// usage snapshots and routes, and applies the answer.
//
// On 2026-11-19 five unattended line hands each started on an account at its
// weekly limit while the machine had another with room, and each stopped on
// its first turn. Nothing between the account a launch was handed (a pin the
// machine kept, the fleet store, the launch profile, the keychain) and the
// process asked whether that account could serve a turn. This is that question.
//
// A pin a person chose (`--account`) is theirs: the launch keeps it and says it
// is spent. Every other launch moves to the account auto-switch would pick
// (fallbackProfiles: reachable, not kept for a job, not spent, most headroom).
// When every account is spent it runs on the one that frees up first, so the
// session parks on the limit banner and the machine's recovery mode resumes it
// at that reset.

import { fallbackProfiles, isUsageExhausted, peggedWindow, type CcUsage } from "@codecast/shared/contracts";

export interface LaunchOption {
  name: string;
  email?: string;
  usage?: CcUsage | null;
  login_expired_at?: number | null;
  access_refused_at?: number | null;
  setup_token?: { expires_at: number } | null;
  reserved_for?: string | null;
}

export interface LaunchChoiceInput {
  /** The profile the launch lands on as asked: the pin, else the fleet
   *  store's, the launch profile's or the keychain's. Undefined when no saved
   *  profile covers it, so nothing is known about its windows. */
  natural: LaunchOption | undefined;
  /** A person named the account (`--account`), rather than the machine. */
  personPin: boolean;
  /** Other profiles this launch could run on now (a route exists for each).
   *  Read only when the natural account is spent. */
  others: () => LaunchOption[];
  now: number;
  models?: readonly string[];
}

export type LaunchChoice =
  | { kind: "keep"; note?: string }
  | { kind: "move"; to: string; note: string }
  | { kind: "wait"; to: string; resets_at?: number; note: string };

/** When an account can serve a turn again: its longest pegged window's reset,
 *  or its spend block's end, whichever is later. Undefined when unknown. */
export function usableAgainAt(usage: CcUsage | null | undefined, now: number): number | undefined {
  const pegged = peggedWindow(usage, now)?.resets_at;
  const blocked = (usage?.blocked_until ?? 0) > now ? usage!.blocked_until! : undefined;
  if (pegged === undefined) return blocked;
  return blocked === undefined ? pegged : Math.max(pegged, blocked);
}

function until(at: number | undefined): string {
  return at ? `until ${new Date(at).toISOString()}` : "with no known reset";
}

export function chooseLaunchAccount(input: LaunchChoiceInput): LaunchChoice {
  const { natural, now, models } = input;
  if (!natural || !isUsageExhausted(natural.usage, now, models)) return { kind: "keep" };
  const spentUntil = usableAgainAt(natural.usage, now);
  if (input.personPin) {
    return { kind: "keep", note: `cc_account "${natural.name}" was asked for by name and is at its limit ${until(spentUntil)}; launching on it anyway` };
  }
  const others = input.others();
  const [best] = fallbackProfiles(others, natural.email, now, models);
  if (best) {
    return { kind: "move", to: best.name, note: `"${natural.name}" is at its limit ${until(spentUntil)}; launching on "${best.name}", which has room` };
  }
  // Every account is spent: the one that frees up first. An unknown reset
  // sorts last, so a known one always wins over a guess.
  const ranked = [natural, ...others.filter((o) => o.name !== natural.name)]
    .filter((o) => !o.access_refused_at)
    .map((o) => ({ o, at: usableAgainAt(o.usage, now) }))
    .sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
  const first = ranked[0] ?? { o: natural, at: spentUntil };
  return {
    kind: "wait",
    to: first.o.name,
    ...(first.at !== undefined ? { resets_at: first.at } : {}),
    note: `every saved account is at its limit; launching on "${first.o.name}", the first to reset (${until(first.at)}), so the session parks there and resumes at that reset`,
  };
}
