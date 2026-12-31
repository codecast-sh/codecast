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
  claude_profiles?: DeviceClaudeProfileInventory;
  claude_profile_looks?: ClaudeProfileLooks;
  codex_profiles?: Device["codex_profiles"];
  opencode_profiles?: Device["opencode_profiles"];
  agent_profile_looks?: Device["agent_profile_looks"];
}
/** The accounts feed's own machines (accountSwitch.listAccountProfiles), each with the saved accounts it reports. */
export interface AccountMachine { device_id: string; label: string; profiles: Array<{ name: string; pool_share_id?: string | null }> }

const machineName = (m: { label: string; display_name?: string | null }) => m.display_name || m.label;

/** The union of the names the machines report, each with the machines of the same kind that lack it. A machine is its
 *  device, not its label: two machines that carry one label are two machines. */
function union(perMachine: Array<{ id: string; machine: string; names: Array<{ name: string; label?: string }> }>): PinChoice[] {
  const seen = new Map<string, { label: string; has: Set<string> }>();
  for (const m of perMachine) {
    for (const n of m.names) {
      const hit = seen.get(n.name) ?? { label: n.label ?? n.name, has: new Set<string>() };
      hit.has.add(m.id);
      seen.set(n.name, hit);
    }
  }
  return [...seen].map(([name, hit]) => ({ name, label: hit.label, missingOn: perMachine.filter((m) => !hit.has.has(m.id)).map((m) => m.machine), reported: true })).sort((a, b) => a.label.localeCompare(b.label));
}

/** A pin the trigger holds stays a choice. One no machine reports names no machine now (`reported` false). A saved account
 *  a team pool copied onto a machine is on that machine, though not the viewer's own to name: it is reported there and
 *  lacking on the others (`carried`: the machines that hold it, by what they are called). */
function withHeld(choices: PinChoice[], held: string | undefined, carried: Array<{ machine: string; has: boolean }> = []): PinChoice[] {
  if (!held || choices.some((c) => c.name === held)) return choices;
  const reported = carried.some((m) => m.has);
  return [...choices, { name: held, label: held, missingOn: reported ? carried.filter((m) => !m.has).map((m) => m.machine) : [], reported }];
}

/** The profiles of an agent after Claude, from the same roster rows the new-session picker reads. A machine counts only while its daemon can start them. */
function agentChoices(machines: readonly PinMachine[], agent: AgentProfileAgent): PinChoice[] {
  return union(machines.filter((m) => launchableAgentProfiles(m, agent).length > 0).map((m) => {
    const launchable = new Set(launchableAgentProfiles(m, agent).map((p) => p.id));
    return { id: m.device_id, machine: machineName(m), names: agentProfilesWithLooks(m, agent).filter((p) => launchable.has(p.id)).map((p) => ({ name: p.id, label: p.name })) };
  }));
}

/** The accounts and profiles to offer. A saved account a team pool copied onto a machine is not the viewer's own to
 *  name, so it is left out (it carries `pool_share_id`). */
export function pinChoices(input: { accounts: readonly AccountMachine[]; machines: readonly PinMachine[]; held: TriggerPin }): { accounts: PinChoice[]; profiles: Record<TriggerProfileKind, PinChoice[]> } {
  // A machine that reports no saved account at all reports nothing about accounts (an older daemon, a machine with none
  // set up), so it is not one that lacks this one.
  const reporting = input.accounts.filter((m) => m.profiles.length > 0);
  const accounts = union(reporting.map((m) => ({ id: m.device_id, machine: m.label, names: m.profiles.filter((p) => !p.pool_share_id).map((p) => ({ name: p.name })) })));
  const profiles = union(input.machines.filter((m) => launchableClaudeProfiles(m).length > 0).map((m) => {
    const launchable = new Set(launchableClaudeProfiles(m).map((p) => p.id));
    return { id: m.device_id, machine: machineName(m), names: claudeProfilesWithLooks(m).filter((p) => launchable.has(p.id)).map((p) => ({ name: p.id, label: p.name })) };
  }));
  const carried = reporting.map((m) => ({ machine: m.label, has: m.profiles.some((p) => p.name === input.held.cc_account) }));
  return {
    accounts: withHeld(accounts, input.held.cc_account, carried),
    profiles: {
      claude: withHeld(profiles, input.held.claude_profile),
      codex: withHeld(agentChoices(input.machines, "codex"), input.held.codex_profile),
      opencode: withHeld(agentChoices(input.machines, "opencode"), input.held.opencode_profile),
    },
  };
}

/** A signature of what the pickers read of the roster, so the form wakes for a changed profile list and not for a beat. */
export function pinRosterSig(roster: ReadonlyArray<PinMachine>): string {
  return roster.map((m) => `${m.device_id}|${machineName(m)}|${m.claude_profiles?.hash ?? ""}|${m.claude_profiles?.can_launch ? 1 : 0}|${m.claude_profile_looks ? JSON.stringify(m.claude_profile_looks) : ""}|${AGENT_PROFILE_AGENTS.map((a) => {
    const report: { hash?: string; can_launch?: boolean } | null | undefined = m[`${a}_profiles`];
    return `${report?.hash ?? ""}|${report?.can_launch ? 1 : 0}|${m.agent_profile_looks?.[a] ? JSON.stringify(m.agent_profile_looks[a]) : ""}`;
  }).join("|")}`).join("\n");
}

/** A signature of the saved accounts each machine reports. */
export function pinAccountsSig(machines: ReadonlyArray<AccountMachine>): string {
  return machines.map((m) => `${m.device_id}|${m.label}|${m.profiles.map((p) => `${p.name}${p.pool_share_id ? "~" : ""}`).join(",")}`).join("\n");
}
