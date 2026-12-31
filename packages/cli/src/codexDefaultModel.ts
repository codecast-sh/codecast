// The person's synced default model (users.default_models.codex) is an OpenAI
// model name. A machine whose Codex runs on another provider (amazon-bedrock,
// say) serves the same models under other names, so the default would 404
// there. The server marks a model it filled in from that default
// (`model_default` on start_session, resume_session and the export); this
// module drops such a model when this machine's Codex is not on OpenAI, which
// leaves the choice to the machine's own Codex config. A model somebody named
// carries no mark and always stands.

import { findModelOption, modelOptionKey, type AgentClientId, type ModelOption } from "@codecast/shared/contracts";
import type { CodexAppServer } from "./codexAppServer.js";
import { codexConfigValue } from "./codexProfileInventory.js";
import { codexHome } from "./codexUsage.js";

/** The provider Codex runs on when its config names none. */
const OPENAI_PROVIDER = "openai";

type ProviderSource = Pick<CodexAppServer, "configuredProvider">;

/** The provider a Codex home's config.toml names, for a transcript rebuilt into it. */
export const codexProviderIn = async (home: string = codexHome()): Promise<string> => (await codexConfigValue(home, "model_provider")) ?? OPENAI_PROVIDER;

/** The provider this machine's Codex uses in `cwd`: asked of the running
 *  app-server, which resolves every config layer, else read from config.toml. */
async function machineCodexProvider(server: ProviderSource | null | undefined, cwd: string | null | undefined, home: string): Promise<string> {
  const told = server ? await server.configuredProvider(cwd ?? undefined).catch(() => undefined) : undefined;
  if (told !== undefined) return told ?? OPENAI_PROVIDER;
  return codexProviderIn(home);
}

/** The model to launch with, given a command's (or an export's) `model` and
 *  whether it is only the synced default. Undefined leaves it to the agent. */
export async function launchModelHere(
  agentType: string,
  asked: { model?: unknown; model_default?: unknown },
  cwd: string | null | undefined,
  server: ProviderSource | null | undefined,
  home: string = codexHome(),
): Promise<string | undefined> {
  const model = typeof asked.model === "string" ? asked.model : undefined;
  if (!model || agentType !== "codex" || asked.model_default !== true) return model;
  return (await machineCodexProvider(server, cwd, home)) === OPENAI_PROVIDER ? model : undefined;
}

/** The picker option a start_session launches with. A start carries a picker key
 *  ("opus") or a stored model id ("claude-opus-5-5"); both name one option. */
export async function launchOptionHere(
  agentType: AgentClientId,
  asked: { model?: unknown; model_default?: unknown },
  cwd: string | null | undefined,
  server: ProviderSource | null | undefined,
  log: (line: string) => void,
): Promise<ModelOption | undefined> {
  const model = await launchModelHere(agentType, asked, cwd, server);
  if (model) return findModelOption(agentType, model) ?? findModelOption(agentType, modelOptionKey(model, agentType));
  if (asked.model) log(`[DEFAULT-MODEL] Codex here is not on OpenAI: using its own configured model, not the synced default ${asked.model}`);
  return undefined;
}
