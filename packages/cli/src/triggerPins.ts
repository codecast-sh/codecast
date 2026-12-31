// The account or profile a trigger's spawned run launches on, when the trigger pins one (`cast trigger add --account` or
// `--profile`). A pin is a choice about who pays, so a pin this machine cannot honor fails the run with the reason
// on the trigger's log. It never falls back to the fleet account or the active login, whatever is left in reach:
// the launch prefix a pin resolves to is checked against the pin itself, and a mismatch is a failure. A Claude run
// resolves to an account or a provider profile (resolveRunAccount), an OpenCode run to an OpenCode profile
// (resolveRunProfile), a Codex run to a Codex profile (resolveRunCodexProfile), which lives only in its own Codex
// app-server: that run is a thread there (codexTriggerRun), never a pane.
import { PIN_NEVER_FALLS_BACK } from "@codecast/shared/contracts/triggerAgent";
import { launchAccountPrefix, pinnedAccountProblem } from "./ccAccounts.js";
import { fixedPinPrefix } from "./fixedPinLaunch.js";
import { launchesOnPin } from "./profileShared.js";
import { requireSourced } from "./providerKeyLaunch.js";
import type { ResolvedCodexProfile } from "./codexProfileLaunch.js";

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
  /** The launch of an OpenCode profile, the one a session starts under. Throws what that launch throws. Left out, the real one. */
  opencodeLaunch?: (id: string) => Promise<{ prefix: string; args(args: string[]): string[] }>;
}

const realDeps = (): PinDeps => ({
  accountProblem: pinnedAccountProblem,
  accountPrefix: launchAccountPrefix,
  profileLaunch: async (id) => (await import("./claudeProfileLaunch.js")).claudeProfileLaunch({ id }),
  // No server and no conversation: the pin is the trigger's, read from the row it was claimed as, so nothing remote can
  // fail it and nothing is remembered for a session that does not exist yet (its store names its profile once it syncs).
  opencodeLaunch: async (id) => {
    const launch = await (await import("./opencodeProfileLaunch.js")).opencodeProfileLaunchFor(null, undefined, { id });
    if (!launch) throw new Error("no launch"); // unreachable: a named profile either launches or throws
    return launch;
  },
});

/** What an OpenCode run launches under: the env file the run sources first, and the argv the profile rewrites. */
export interface TriggerRunProfile {
  prefix: string;
  args(args: string[]): string[];
  /** What the pin names, for the log. */
  pinned: string;
}

/** Why this machine has no OpenCode profile `id`, or null. Reads the disk only; starts and writes nothing. */
export async function opencodeProfileProblem(id: string): Promise<string | null> {
  try {
    await (await import("./opencodeProfileLaunch.js")).resolveOpencodeProfile(null, undefined, { id });
    return null;
  } catch (err) {
    return (err as Error)?.name === "OpencodeProfileUnavailableError" ? `OpenCode profile "${id}" is not on this machine` : `OpenCode profile "${id}" could not be checked on this machine`;
  }
}

/** The profile an opencode run launches under, or undefined when the trigger pins none. Throws TriggerPinError when this
 *  machine cannot launch it: the profile is gone, OpenCode is missing or too old for profiles, or anything else the launch
 *  meets. Whatever it throws, the run is not started on the machine's own OpenCode login. */
export async function resolveRunProfile(
  task: { opencode_profile?: string | null },
  deps: Pick<PinDeps, "opencodeLaunch"> = {},
): Promise<TriggerRunProfile | undefined> {
  const id = task.opencode_profile;
  if (!id) return undefined;
  try {
    const launch = await (deps.opencodeLaunch ?? realDeps().opencodeLaunch!)(id);
    if (!launch.prefix) throw new TriggerPinError(`OpenCode profile "${id}" has no launch file on this machine`); // a run with no prefix is the machine's own login
    // The prefix is already chained with `&&`: a profile whose env file cannot be sourced starts nothing.
    return { prefix: launch.prefix, args: (args) => launch.args(args), pinned: `profile ${id}` };
  } catch (err) {
    if (err instanceof TriggerPinError) throw err;
    const name = (err as Error)?.name;
    if (name === "OpencodeProfileUnavailableError") {
      throw new TriggerPinError(`OpenCode profile "${id}" is not on this machine. Restore it, or change the trigger's profile`);
    }
    // The profile launch words its own refusals without the machine (OpenCode missing, v1: they end in a full stop).
    if (name === "OpencodeProfileRefusedError") throw new TriggerPinError(`OpenCode profile "${id}" cannot start here: ${(err as Error).message.replace(/\.$/, "")}`);
    throw new TriggerPinError(`OpenCode profile "${id}" could not be started on this machine`);
  }
}

/** What a Codex run under a profile starts with: the profile as this machine has it, and the model it asks for. */
export interface TriggerRunCodexProfile {
  profile: ResolvedCodexProfile;
  /** What the pin names, for the log. */
  pinned: string;
}

/** The Codex profile a codex run starts its thread under, or undefined when the trigger pins none. Throws TriggerPinError
 *  when this machine does not have it, or it lists models and the trigger asks for one it lacks (the rule a session under
 *  the profile gets, codexProfileRefusal): the run is never started on the machine's own Codex login. Reads the disk only. */
export async function resolveRunCodexProfile(
  task: { codex_profile?: string | null; model?: string | null },
  deps: { profile?: (id: string) => Promise<ResolvedCodexProfile>; models?: (id: string) => Promise<string[]> } = {},
): Promise<TriggerRunCodexProfile | undefined> {
  const id = task.codex_profile;
  if (!id) return undefined;
  const asked = task.model && task.model !== "default" ? task.model : undefined;
  try {
    const profile = await (deps.profile ?? (async (name) => (await (await import("./codexProfileLaunch.js")).codexProfileLaunchFor(null, undefined, { id: name, model: asked }))!))(id);
    const listed = await (deps.models ?? (async (name) => (await (await import("./codexProfileInventory.js")).collectCodexProfileHomes()).find((p) => p.profile.id === name)?.profile.models.map((m) => m.id) ?? []))(id);
    if (asked && listed.length > 0 && !listed.includes(asked)) throw new TriggerPinError(`Codex profile "${id}" has no model "${asked}". Change the trigger's model, or its profile`);
    return { profile, pinned: `profile ${id}` };
  } catch (err) {
    if (err instanceof TriggerPinError) throw err;
    const name = (err as Error)?.name;
    // The profile's own wording says nothing about the machine, and the trigger's way out differs.
    if (name === "CodexProfileUnavailableError") throw new TriggerPinError(`Codex profile "${id}" is not on this machine. Restore it, or change the trigger's profile`);
    throw new TriggerPinError(`Codex profile "${id}" could not be checked on this machine`);
  }
}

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
