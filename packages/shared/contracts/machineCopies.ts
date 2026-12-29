/** What a machine gets from the laptops that copy to it, by its reservation (contracts/cloudPlacement). */

import { isCiReservation, isRecordsReservation } from "./cloudPlacement";

/** What a laptop's own copies may do on a machine. */
export interface MachineCopies {
  /** "renewals": a Claude or Codex login the machine already has gets its new value (cli remote/recordsLogins.ts); nothing is added, removed or rewritten as it was. */
  signIns: "all" | "renewals" | "none";
  /** Whether the laptop readies the machine's home: instruction files, agent settings, tools, git, codecast updates. */
  home: boolean;
}

/**
 * What a machine gets from a laptop, by its reservation: the one answer every copy asks. Of a CI machine this says
 * only that no push loop picks it for sign-ins (credentialPushHosts); its home is readied when it is named.
 */
export function machineCopies(d: { reserved_for?: string | null } | null | undefined): MachineCopies {
  if (isRecordsReservation(d)) return { signIns: "renewals", home: false };
  return { signIns: isCiReservation(d) ? "none" : "all", home: true };
}
