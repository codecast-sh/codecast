// What the trigger form offers to pick: every agent a trigger can run, and the Claude accounts and the Claude, Codex and
// OpenCode profiles of the viewer's OWN machines (the accounts feed and the device roster only ever hold the viewer's own).
// A name exists per machine, so the choices are the union of what the machines report, each with the machines that lack it.
// A pin the trigger already holds stays a choice even when no machine reports it now. PURE: no store or DOM.
import { AGENT_LAUNCH_OPTIONS } from "@codecast/shared/contracts";
import { TRIGGER_CLIENT_SUPPORT, triggerClientOf, triggerProfileKindOf, type TriggerProfileKind } from "@codecast/shared/contracts/triggerAgent";
import { AGENT_PROFILE_AGENTS, agentProfilesWithLooks, launchableAgentProfiles, type AgentProfileAgent } from "@codecast/shared/contracts/agentProfile";
import { claudeProfilesWithLooks, launchableClaudeProfiles, type ClaudeProfileLooks } from "@codecast/shared/contracts/claudeProfileLook";
import type { DeviceClaudeProfileInventory } from "@codecast/shared/contracts/modelOptions";
import type { Device } from "./deviceRow";
import { deviceSeesPath } from "./machinePicker";
import type { TriggerPin } from "../app/triggers/triggerFormCheck";

/** The agents the form offers, in the order and under the names of the new-session picker (the registry's launch
 *  options), limited to what a trigger can run. Derived from the support table, never from a second list. */
export function triggerAgentOptions(): Array<{ id: string; label: string }> {
  return AGENT_LAUNCH_OPTIONS.filter((o) => Object.prototype.hasOwnProperty.call(TRIGGER_CLIENT_SUPPORT, o.id)).map((o) => ({ id: o.id, label: o.label }));
}

/** Which profiles the picker lists for this agent: Claude's provider profiles, Codex's or OpenCode's. */
export const pinProfileKind = (agent: string): TriggerProfileKind | undefined => {
  const client = triggerClientOf(agent);
  return client !== null && TRIGGER_CLIENT_SUPPORT[client].profile ? triggerProfileKindOf(client) : undefined;
};

/** Whether the form can pick an account or a profile for a run on this agent: Claude's accounts and provider profiles, or
 *  Codex's or OpenCode's profiles. */
export function agentTakesPin(agent: string): boolean {
  return pinProfileKind(agent) !== undefined;
}

/** One account or profile the form can pick. `missingOn` are the machines that report the kind of pin and lack this
 *  one: a run on such a machine is refused, never run on another account. `reported` is false for a pin the trigger holds
 *  that no machine reports now. */
export interface PinChoice { name: string; label: string; missingOn: string[]; reported: boolean }

export interface PinMachine {
  device_id: string;
  label: string;
  display_name?: string | null;
  is_remote?: boolean;
  local_project_roots?: string[];
  claude_profiles?: DeviceClaudeProfileInventory;
  claude_profile_looks?: ClaudeProfileLooks;
  codex_profiles?: Device["codex_profiles"];
  opencode_profiles?: Device["opencode_profiles"];
  agent_profile_looks?: Device["agent_profile_looks"];
}
/** The accounts feed's own machines (accountSwitch.listAccountProfiles), each with the saved accounts it reports. */
export interface AccountMachine { device_id: string; label: string; profiles: Array<{ name: string; pool_share_id?: string | null }> }

const machineName = (m: { label: string; display_name?: string | null }) => m.display_name || m.label;

/** The machines a trigger can run on, by device id, or null when that is not known (nothing is then said of a machine). */
export type Runnable = ReadonlySet<string> | null | undefined;
const canRunOn = (runnable: Runnable, id: string): boolean => !!runnable && runnable.has(id);

/** Where a trigger's run may start, as the form knows it: the machine it is bound to (`cast trigger add` binds one, an
 *  edit of it carries it), the folder it runs in, and whether it belongs to a project (whose folder the form does not hold). */
export interface RunWhere { bound?: string | null; path?: string | null; project?: boolean }

/** The machines that can take a run of this trigger, or null when that cannot be told. The rules are the daemon's and the
 *  server's: a trigger bound to a machine runs only there (canServeTask in cli/src/taskScheduler.ts,
 *  and the server's claim). One that is not runs on a machine that has its folder
 *  (the folder exists there, which the roster knows as the roots it reports, read
 *  with the prefix rule the server's pathUnderRoot has), and one with no folder only on a machine that is not remote. A machine that is offline still counts: the trigger waits for it. */
export function runnableMachines(where: RunWhere, machines: ReadonlyArray<Pick<PinMachine, "device_id" | "is_remote" | "local_project_roots">>): Set<string> | null {
  if (where.bound) return new Set([where.bound]);
  const path = where.path?.trim();
  if (path) {
    const has = machines.filter((m) => deviceSeesPath({ local_project_roots: m.local_project_roots }, path));
    return has.length ? new Set(has.map((m) => m.device_id)) : null; // no machine has the folder, or none has told its folders yet: unknown
  }
  if (where.project) return null; // a project's own folder is the server's to resolve
  return new Set(machines.filter((m) => m.is_remote === false).map((m) => m.device_id));
}

/** The union of the names the machines report, each with the machines of the same kind that lack it and can run the
 *  trigger. A machine is its device, not its label: two machines that carry one label are two machines. */
function union(perMachine: Array<{ id: string; machine: string; names: Array<{ name: string; label?: string }> }>, runnable?: Runnable): PinChoice[] {
  const seen = new Map<string, { label: string; has: Set<string> }>();
  for (const m of perMachine) {
    for (const n of m.names) {
      const hit = seen.get(n.name) ?? { label: n.label ?? n.name, has: new Set<string>() };
      hit.has.add(m.id);
      seen.set(n.name, hit);
    }
  }
  return [...seen].map(([name, hit]) => ({ name, label: hit.label, missingOn: perMachine.filter((m) => !hit.has.has(m.id) && canRunOn(runnable, m.id)).map((m) => m.machine), reported: true })).sort((a, b) => a.label.localeCompare(b.label));
}

/** A pin the trigger holds stays a choice. One no machine reports names no machine now (`reported` false). A saved account
 *  a team pool copied onto a machine is on that machine, though not the viewer's own to name: it is reported there and
 *  lacking on the others (`carried`: the machines that hold it, by what they are called). */
function withHeld(choices: PinChoice[], held: string | undefined, carried: Array<{ id: string; machine: string; has: boolean }> = [], runnable?: Runnable): PinChoice[] {
  if (!held || choices.some((c) => c.name === held)) return choices;
  const reported = carried.some((m) => m.has);
  return [...choices, { name: held, label: held, missingOn: reported ? carried.filter((m) => !m.has && canRunOn(runnable, m.id)).map((m) => m.machine) : [], reported }];
}

/** The profiles of an agent after Claude, from the same roster rows the new-session picker reads. A machine counts only while its daemon can start them. */
function agentChoices(machines: readonly PinMachine[], agent: AgentProfileAgent, runnable?: Runnable): PinChoice[] {
  return union(machines.filter((m) => launchableAgentProfiles(m, agent).length > 0).map((m) => {
    const launchable = new Set(launchableAgentProfiles(m, agent).map((p) => p.id));
    return { id: m.device_id, machine: machineName(m), names: agentProfilesWithLooks(m, agent).filter((p) => launchable.has(p.id)).map((p) => ({ name: p.id, label: p.name })) };
  }), runnable);
}

export interface PinChoices { accounts: PinChoice[]; profiles: Record<TriggerProfileKind, PinChoice[]> }

/** The accounts and profiles to offer. A saved account a team pool copied onto a machine is not the viewer's own to
 *  name, so it is left out (it carries `pool_share_id`). `runnable` are the machines the trigger can run on: only those
 *  are named as lacking a choice. */
export function pinChoices(input: { accounts: readonly AccountMachine[]; machines: readonly PinMachine[]; held: TriggerPin; runnable?: Runnable }): PinChoices {
  const { runnable } = input;
  // A machine that reports no saved account at all reports nothing about accounts (an older daemon, a machine with none
  // set up), so it is not one that lacks this one.
  const reporting = input.accounts.filter((m) => m.profiles.length > 0);
  const accounts = union(reporting.map((m) => ({ id: m.device_id, machine: m.label, names: m.profiles.filter((p) => !p.pool_share_id).map((p) => ({ name: p.name })) })), runnable);
  const profiles = union(input.machines.filter((m) => launchableClaudeProfiles(m).length > 0).map((m) => {
    const launchable = new Set(launchableClaudeProfiles(m).map((p) => p.id));
    return { id: m.device_id, machine: machineName(m), names: claudeProfilesWithLooks(m).filter((p) => launchable.has(p.id)).map((p) => ({ name: p.id, label: p.name })) };
  }), runnable);
  const carried = reporting.map((m) => ({ id: m.device_id, machine: m.label, has: m.profiles.some((p) => p.name === input.held.cc_account) }));
  return {
    accounts: withHeld(accounts, input.held.cc_account, carried, runnable),
    profiles: {
      claude: withHeld(profiles, input.held.claude_profile, [], runnable),
      codex: withHeld(agentChoices(input.machines, "codex", runnable), input.held.codex_profile, [], runnable),
      opencode: withHeld(agentChoices(input.machines, "opencode", runnable), input.held.opencode_profile, [], runnable),
    },
  };
}

/** How many ways this agent offers to pay for a run: its profiles, and for Claude the saved accounts, where the machine's own
 *  login counts as one account while no saved account is reported. The form offers a choice from two on. */
export function pinOfferCount(choices: PinChoices, kind: TriggerProfileKind): number {
  return ((kind === "claude" ? choices.accounts.length : 0) || 1) + choices.profiles[kind].length;
}

/** A short digest of a machine's folders, so the signature stays short however many it reports. */
function rootsDigest(roots: readonly string[] | undefined): string {
  let h = 0;
  for (const r of roots ?? []) for (let i = 0; i < r.length; i++) h = (Math.imul(h, 31) + r.charCodeAt(i) + 1) | 0;
  return `${roots?.length ?? 0}:${h}`;
}

/** A signature of what the pickers read of the roster, so the form wakes for a changed profile list and not for a beat. */
export function pinRosterSig(roster: ReadonlyArray<PinMachine>): string {
  return roster.map((m) => `${m.device_id}|${machineName(m)}|${m.is_remote ? 1 : 0}|${rootsDigest(m.local_project_roots)}|${m.claude_profiles?.hash ?? ""}|${m.claude_profiles?.can_launch ? 1 : 0}|${m.claude_profile_looks ? JSON.stringify(m.claude_profile_looks) : ""}|${AGENT_PROFILE_AGENTS.map((a) => {
    const report: { hash?: string; can_launch?: boolean } | null | undefined = m[`${a}_profiles`];
    return `${report?.hash ?? ""}|${report?.can_launch ? 1 : 0}|${m.agent_profile_looks?.[a] ? JSON.stringify(m.agent_profile_looks[a]) : ""}`;
  }).join("|")}`).join("\n");
}

/** A signature of the saved accounts each machine reports. */
export function pinAccountsSig(machines: ReadonlyArray<AccountMachine>): string {
  return machines.map((m) => `${m.device_id}|${m.label}|${m.profiles.map((p) => `${p.name}${p.pool_share_id ? "~" : ""}`).join(",")}`).join("\n");
}
