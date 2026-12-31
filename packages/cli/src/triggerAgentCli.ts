// `cast trigger add` and `update`: the agent and the account pin a trigger's runs launch on, checked where the
// person types them. index.ts loads this inside the commands that need it (bench/bootGraph.guard.test.ts). A client that cannot do what was asked says so now, not at 3 am in a run nobody watches.
import { type TriggerDefinitionLimits, triggerAgentNotes, triggerAgentRefusal, triggerClientNames, triggerClientOf, triggerProfileFieldOf, triggerProfileKindOf } from "@codecast/shared/contracts/triggerAgent";

/** What a fleet-wide switch or continue says about the trigger runs it left on their pinned account. */
export const leftPinnedNote = (n?: number): string => (n ? ` (${n} trigger run(s) held to a pinned account stayed where they are. Switch or continue one from its own card)` : "");

export interface TriggerAgentFlags {
  agent?: string;
  as?: string;
  account?: string;
  profile?: string;
  safe?: boolean;
  mode?: string;
  device?: string;
  /** An edit: an agent that was not typed is the stored one, which only the server knows. */
  update?: boolean;
}

export interface TriggerAgentDeps {
  /** The definition's client and limits, or undefined when it names none. Throws when the definition cannot be read. */
  definition?: (name: string) => Promise<(TriggerDefinitionLimits & { agent?: string }) | undefined>;
  /** Why this machine has no such saved account, or null. */
  accountProblem?: (name: string) => string | null | Promise<string | null>;
  /** Why this machine has no such profile of this kind (a Claude provider profile or an OpenCode one), or null. */
  profileProblem?: (id: string, kind: "claude" | "opencode") => string | null | Promise<string | null>;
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
  let definition: (TriggerDefinitionLimits & { agent?: string }) | undefined;
  let agentKnown = !!agent || !flags.update; // whose profile --profile is, for the check of this machine's
  if (flags.as && deps.definition) {
    try {
      definition = await deps.definition(flags.as);
      if (!agent) effective = definition?.agent;
    } catch (err) {
      if (!agent) agentKnown = false;
      say(`could not read the definition "${flags.as}" to check what its client can do: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (agent && !triggerClientOf(agent)) return { error: `Unknown agent "${flags.agent}". Use one of: ${triggerClientNames().join(", ")}` };
  const refusal = triggerAgentRefusal({
    agent_type: effective,
    mode: flags.safe ? "propose" : flags.mode,
    cc_account: flags.account,
    [triggerProfileFieldOf(effective)]: flags.profile, // `--profile` is the profile of the client the run is
    definition,
  });
  if (refusal) return { error: refusal };
  for (const note of triggerAgentNotes({ agent_type: effective, agent_definition: flags.as, definition })) say(`note: ${note}`);
  // The run starts on the machine the trigger is bound to, which may not be this one: a missing account here is a
  // warning, and the run itself is what fails when its own machine lacks the pin.
  if (flags.account && !flags.device && deps.accountProblem) {
    const problem = await deps.accountProblem(flags.account);
    if (problem) say(`warning: ${problem}. A run fails on a machine that lacks its pin, and never starts on another account`);
  }
  const kind = triggerProfileKindOf(triggerClientOf(effective));
  if (flags.profile && agentKnown && !flags.device && deps.profileProblem && (kind === "claude" || kind === "opencode")) {
    const problem = await deps.profileProblem(flags.profile, kind);
    if (problem) say(`warning: ${problem}. A run fails on a machine that lacks its pin, and never starts on the fleet account`);
  }
  return { agent };
}

/** `checkTriggerAgent` for a command: the agent to send, or the reason on stderr and exit 1. */
export async function triggerAgentOrExit(flags: TriggerAgentFlags): Promise<string | undefined> {
  const { agent, error } = await checkTriggerAgent(flags, (line) => console.error(line), liveTriggerAgentDeps());
  if (error) {
    console.error(error);
    process.exit(1);
  }
  return agent;
}

/** The checks' real lookups: the definition from the backend, the account from this machine's saved ones. */
export function liveTriggerAgentDeps(): TriggerAgentDeps {
  return {
    definition: async (name) => {
      const { convexClient } = await import("./remote/cli.js");
      const { client, token, api } = await convexClient();
      const def: (TriggerDefinitionLimits & { agent?: string }) | null = await client.query(api.agentDefinitions.resolve, { api_token: token, name });
      if (!def) throw new Error("no such definition (cast agent ls)");
      return { ...def, name };
    },
    // Loaded here: the account store is not on the boot path of a command that pins nothing.
    accountProblem: async (name) => (await import("./ccAccounts.js")).pinnedAccountProblem(name),
    profileProblem: async (id, kind) => {
      if (kind === "opencode") return (await import("./triggerPins.js")).opencodeProfileProblem(id);
      try {
        await (await import("./claudeProfileLaunch.js")).claudeProfileLaunch({ id });
        return null;
      } catch (err) {
        return (err as Error)?.name === "ClaudeProfileUnavailableError" ? `Claude provider profile "${id}" is not on this machine` : `Claude provider profile "${id}" could not be checked on this machine: ${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
