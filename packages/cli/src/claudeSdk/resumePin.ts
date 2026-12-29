/** Who chose a session's Claude account: a person (`--account`), the machine (it yields when spent), or a trigger (it never moves and never falls back). */
export type AccountPinBy = "person" | "machine" | "task";

/** The account a resume runs on and who chose it. An answer that names no pin (the server could not be asked) leaves the one the session started with. */
export function resumePin(answered: { account?: string; pinBy?: AccountPinBy }, saved: { account?: string; accountPinBy?: AccountPinBy }): { account?: string; accountPinBy?: AccountPinBy } {
  return { account: answered.account, accountPinBy: answered.pinBy ?? (answered.account === saved.account ? saved.accountPinBy : undefined) };
}
