// The account a trigger's spawned run launches on, when the trigger pins one (`cast trigger add --account` or
// `--profile`). A pin is a choice about who pays, so a pin this machine cannot honor fails the run with the reason
// on the trigger's log. It never falls back to the fleet account or the active login, whatever is left in reach:
// the launch prefix a pin resolves to is checked against the pin itself, and a mismatch is a failure.
import { PIN_NEVER_FALLS_BACK } from "@codecast/shared/contracts/triggerAgent";
import { launchAccountPrefix, pinnedAccountProblem } from "./ccAccounts.js";
import { fixedPinPrefix } from "./fixedPinLaunch.js";
import { launchesOnPin } from "./profileShared.js";
import { requireSourced } from "./providerKeyLaunch.js";

export interface TriggerRunAccount {
  /** Put directly in front of the agent command. "" when the trigger pins nothing and the fleet's launch applies. */
  prefix: string;
  /** What the live gate attributes the pane to: the saved account, or the shared store's own name. */
  account?: string;
  /** What the pin names, for the log. */
  pinned?: string;
}

/** The pin could not be honored: the run does not start. */
export class TriggerPinError extends Error {
  constructor(reason: string) {
    super(`${reason}. ${PIN_NEVER_FALLS_BACK}`);
    this.name = "TriggerPinError";
  }
}

export interface PinDeps {
  accountProblem: (name: string) => string | null;
  accountPrefix: typeof launchAccountPrefix;
  profileLaunch: (id: string) => Promise<{ prefix: string; account: string }>;
}

const realDeps = (): PinDeps => ({
  accountProblem: pinnedAccountProblem,
  accountPrefix: launchAccountPrefix,
  profileLaunch: async (id) => (await import("./claudeProfileLaunch.js")).claudeProfileLaunch({ id }),
});

/** The account a claude run launches on. Throws TriggerPinError when its pin cannot carry it. */
export async function resolveRunAccount(
  task: { cc_account?: string | null; claude_profile?: string | null },
  warn: (msg: string) => void,
  deps: PinDeps = realDeps(),
): Promise<TriggerRunAccount> {
  if (task.cc_account && task.claude_profile) throw new TriggerPinError("This trigger pins both an account and a profile");
  if (task.claude_profile) {
    const id = task.claude_profile;
    try {
      const launch = await deps.profileLaunch(id);
      return { prefix: requireSourced(launch.prefix), account: launch.account, pinned: `profile ${id}` };
    } catch (err) {
      // The profile's own message names the id and says nothing about the machine; the trigger's way out differs.
      if ((err as Error)?.name === "ClaudeProfileUnavailableError") {
        throw new TriggerPinError(`Claude provider profile "${id}" is not on this machine. Restore it, or change the trigger's profile`);
      }
      throw err;
    }
  }
  const name = task.cc_account;
  if (!name) {
    const { prefix, account } = deps.accountPrefix(undefined, warn);
    return { prefix, account };
  }
  const problem = deps.accountProblem(name);
  if (problem) throw new TriggerPinError(`Account pin: ${problem}`);
  // A person's pin, never the machine's: it stays on this account when it is spent (chooseLaunchAccount).
  const launch = deps.accountPrefix(name, warn, { pinBy: "person" });
  const { prefix, account } = launch;
  if (!launchesOnPin(launch, name)) {
    // The store can move between the two reads above, and a pooled copy has no sign-in of its own to renew.
    if (account && launch.profile) throw new TriggerPinError(`Account pin: this machine launches on "${launch.profile}" now, not on "${name}"`);
    throw new TriggerPinError(`Account "${name}" is signed out on this machine (sign in again: cast accounts signin ${name})`);
  }
  return { prefix: fixedPinPrefix({ prefix, account }, name), account, pinned: `account ${name}` };
}
