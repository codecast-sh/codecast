// `cast trigger add` and `update`: the agent and the account pin a trigger's runs launch on, checked where the
// person types them. A client that cannot do what was asked says so now, not at 3 am in a run nobody watches.
import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { triggerAgentNotes, triggerAgentRefusal, triggerClientNames, triggerClientOf } from "@codecast/shared/contracts/triggerAgent";

export const TRIGGER_AGENT_HELP = `Agent: ${Object.keys(LOCAL_AGENT_CLIENTS).join(", ")} (default: claude, or the --as definition's)`;

export interface TriggerAgentFlags {
  agent?: string;
  as?: string;
  account?: string;
  profile?: string;
  safe?: boolean;
  mode?: string;
  device?: string;
}

export interface TriggerAgentDeps {
  /** The definition's client, or undefined when it names none. Throws when the definition cannot be read. */
  definitionAgent?: (name: string) => Promise<string | undefined>;
  /** Why this machine has no such saved account, or null. */
  accountProblem?: (name: string) => string | null | Promise<string | null>;
}

/** The agent value to send (lowercased, `claude-code` read as claude; undefined when none was typed), or the reason it
 *  cannot run. Notes about what the client gives up go to `say`. */
export async function checkTriggerAgent(
  flags: TriggerAgentFlags,
  say: (line: string) => void,
  deps: TriggerAgentDeps = {},
): Promise<{ agent?: string; error?: string }> {
  const agent = flags.agent ? flags.agent.toLowerCase().replace(/^claude[_-]code$/, "claude") : undefined;
  let effective = agent;
  if (!agent && flags.as && deps.definitionAgent) {
    try {
      effective = await deps.definitionAgent(flags.as);
    } catch (err) {
      say(`could not read the definition "${flags.as}" to check what its client can do: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (agent && !triggerClientOf(agent)) return { error: `Unknown agent "${flags.agent}". Use one of: ${triggerClientNames().join(", ")}` };
  const refusal = triggerAgentRefusal({
    agent_type: effective,
    mode: flags.safe ? "propose" : flags.mode,
    cc_account: flags.account,
    claude_profile: flags.profile,
  });
  if (refusal) return { error: refusal };
  for (const note of triggerAgentNotes({ agent_type: effective, agent_definition: flags.as })) say(`note: ${note}`);
  // The run starts on the machine the trigger is bound to, which may not be this one: a missing account here is a
  // warning, and the run itself is what fails when its own machine lacks the pin.
  if (flags.account && !flags.device && deps.accountProblem) {
    const problem = await deps.accountProblem(flags.account);
    if (problem) say(`warning: ${problem}. A run fails on a machine that lacks its pin, and never starts on another account`);
  }
  return { agent };
}

/** The checks' real lookups: the definition from the backend, the account from this machine's saved ones. */
export function liveTriggerAgentDeps(): TriggerAgentDeps {
  return {
    definitionAgent: async (name) => {
      const { convexClient } = await import("./remote/cli.js");
      const { client, token, api } = await convexClient();
      const def: { agent?: string } | null = await client.query(api.agentDefinitions.resolve, { api_token: token, name });
      if (!def) throw new Error("no such definition (cast agent ls)");
      return def.agent;
    },
    // Loaded here: the account store is not on the boot path of a command that pins nothing.
    accountProblem: async (name) => (await import("./ccAccounts.js")).pinnedAccountProblem(name),
  };
}
