// What a spawned trigger run launches: the binary and flags, and the shell script the pane runs.
import * as crypto from "crypto";
import { type Config, getAgentArgs } from "./config/types.js";
import { appendModelEffortFlags, buildPrintArgs, getConfiguredAgentArgs, getDefaultParamFlags, getPermissionFlags, launchBinary, resolvePrintModelAlias } from "./launchCommand.js";
import { SAFE_MODE_DENY_RULES, SAFE_MODE_MANDATE, definitionLaunchFlags, describeDropped } from "./agentLaunch.js";
import { resolveAgentLaunch, type AgentDefinitionSpec, type LocalAgentClientId } from "@codecast/shared/contracts";
import { triggerAgentRefusal, triggerClientOf } from "@codecast/shared/contracts/triggerAgent";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { whichBin } from "./proc.js";
import { defaultConfigDir } from "./config/configDir.js";
import { providerKeySourcePrefix } from "./providerKeyLaunch.js";
import { resolveRunAccount, type PinDeps, type TriggerRunAccount } from "./triggerPins.js";

/** Where the prompt goes in the argv of a client run: the script reads it from the prompt file. */
export const RUN_PROMPT_PLACEHOLDER = "@@codecast-run-prompt@@";

/** What a run launches: a Claude or Codex run keeps its own flags, and every other client runs its headless form
 *  from the client table, the way `cast exec` does. */
export interface RunLaunch {
  agent: LocalAgentClientId;
  agentBin: string;
  extraAgentArgs: string[];
  runSessionUuid?: string;
  /** What the launch could not honor, for the trigger's log. */
  warnings: string[];
}

/** The binary and flags a spawned run launches with. Pure — the safe-mode
 *  fences, the configured args, the per-trigger model pin and the session id
 *  are all decided here, so they are testable without tmux or a real agent. */
export function buildRunLaunch(
  task: any,
  config: Config,
  definition?: AgentDefinitionSpec,
): RunLaunch {
  // `cast trigger add --as`: the definition picks the client, model and effort
  // unless the trigger pinned them; its tool policy and prompt are appended
  // below through the same flags safe mode uses.
  // A stored value that names no client ran as claude before clients were chosen here, and keeps doing so (only a new add
  // or an update refuses it), with a line on the log.
  const named = task.agent_type ? triggerClientOf(task.agent_type) : undefined;
  const warnings: string[] = [];
  if (named === null) warnings.push(`the trigger's agent "${task.agent_type}" names no client, so the run uses claude as it always has. Set it with cast trigger update --agent`);
  const requested = named === null ? "claude" : named;
  const launch = resolveAgentLaunch(definition, {
    agent: requested ?? undefined,
    model: task.model || undefined,
  }, "claude");
  const client = triggerClientOf(launch.agent);
  if (!client) throw new Error(`${launch.agent} runs on codecast's own servers, not on a machine: a trigger cannot start it here`);
  // A pin or a read-only run the client cannot honor stops the run here, as it stopped the add, and the reason goes on
  // the trigger's log (the caller fails the run with it). The stored value goes in as typed: only the agent stored as
  // exactly "codex" with mode propose has always run unfenced and keeps going (see TriggerAgentChoice.existing).
  const refusal = triggerAgentRefusal({ agent_type: task.agent_type && named ? task.agent_type : client, storedAgent: task.agent_type, mode: task.mode, cc_account: task.cc_account, claude_profile: task.claude_profile, existing: true, definition });
  if (refusal) throw new Error(refusal);
  // The one Codex run armed read-only that keeps going has always run without the fence. Said on the log each firing.
  if (client === "codex" && task.mode === "propose") { // only the legacy row gets here: the refusal above took every other
    warnings.push("codex cannot hold this trigger's read-only mode, so the run is not fenced, as it never was. Run it as claude to keep it");
  }
  if (client !== "claude" && client !== "codex") return buildClientRunLaunch(task, config, client, launch, definition);
  const agentType = client;
  // Build agent command args (will be passed to the script, which quotes them via "$(cat promptFile)")
  let extraAgentArgs: string[] = [];
  let agentBin: string;
  // Assigned for claude runs so completion can link the run's conversation back
  // to the task. `claude --session-id <uuid>` writes <uuid>.jsonl, which the
  // daemon syncs into a conversation keyed by session_id=<uuid>. Left undefined
  // for codex (different session scheme).
  let runSessionUuid: string | undefined;
  if (agentType === "codex") {
    agentBin = "codex";
    const extraArgs = getAgentArgs(config, "codex");
    if (extraArgs) {
      extraAgentArgs.push(...extraArgs.split(/\s+/).filter(Boolean));
    }
    if (!extraAgentArgs.some(a => a.includes("--full-auto") || a.includes("--ask-for-approval") || a.includes("--dangerously-bypass"))) {
      extraAgentArgs.push("--dangerously-bypass-approvals-and-sandbox");
    }
  } else {
    agentBin = "claude";
    extraAgentArgs.push("--dangerously-skip-permissions");
    // Safe mode is fenced in three layers, strongest first: the file-mutation
    // tools are removed outright; SAFE_MODE_DENY_RULES block the
    // state-changing shell commands (deny rules bind even under
    // --dangerously-skip-permissions); and the mandate covers what neither can
    // pattern-match. Anything not "apply" fences — fail closed on a bad value.
    if (task.mode !== "apply") {
      extraAgentArgs.push("--disallowedTools", "Edit", "Write", "NotebookEdit", ...SAFE_MODE_DENY_RULES);
      extraAgentArgs.push("--append-system-prompt", SAFE_MODE_MANDATE);
    }
    if (definition) {
      const flags = definitionLaunchFlags(launch, "claude");
      extraAgentArgs.push(...flags.args);
      if (flags.systemPrompt) extraAgentArgs.push("--system-prompt", flags.systemPrompt);
      else if (flags.appendSystemPrompt && (task.mode === "apply" || flags.appendSystemPrompt !== SAFE_MODE_MANDATE)) {
        extraAgentArgs.push("--append-system-prompt", flags.appendSystemPrompt);
      }
    }
    const extraArgs = getAgentArgs(config, "claude");
    if (extraArgs) {
      const skip = new Set(["--dangerously-skip-permissions"]);
      const extra = extraArgs.split(/\s+/).filter(Boolean);
      for (const arg of extra) {
        if (!skip.has(arg) && !extraAgentArgs.includes(arg)) extraAgentArgs.push(arg);
      }
    }
    // A run parked at a usage limit resumes its own session, so the firing
    // stays one conversation and the agent continues where it stopped.
    // Otherwise a fresh uuid — only auto-assigned if the operator didn't pin
    // one via agent_args.claude.
    if (task.parked_run_session_uuid) {
      const parked: string = task.parked_run_session_uuid;
      runSessionUuid = parked;
      extraAgentArgs.push("--resume", parked);
    } else if (!extraAgentArgs.includes("--session-id")) {
      runSessionUuid = crypto.randomUUID();
      extraAgentArgs.push("--session-id", runSessionUuid);
    }
  }

  // Per-trigger model pin (`cast trigger add --model`), resolved and appended
  // after the configured flags exactly like `cast spawn --model` — the last
  // occurrence wins in both CLIs, so the trigger's choice beats any default.
  const launchClient = agentType === "codex" ? "codex" : "claude";
  appendModelEffortFlags(extraAgentArgs, {
    agentType: launchClient,
    modelAlias: resolvePrintModelAlias(launchClient, launch.model),
    requestedEffort: launch.effort,
  });
  return { agent: client, agentBin, extraAgentArgs, runSessionUuid, warnings };
}

/** The headless run of a client that is neither Claude nor Codex: its binary and argv from the client table
 *  (buildPrintArgs, as `cast exec` builds it), with the prompt left to the script. The client's own session id is not
 *  known before it starts, so the run links to its trigger once its session syncs. */
function buildClientRunLaunch(
  task: any,
  config: Config,
  client: LocalAgentClientId,
  launch: ReturnType<typeof resolveAgentLaunch>,
  definition?: AgentDefinitionSpec,
): RunLaunch {
  const warnings: string[] = [];
  const defFlags = definition ? definitionLaunchFlags(launch, client) : undefined;
  if (definition) {
    const dropped = describeDropped(definition.name, defFlags!.dropped);
    if (dropped) warnings.push(dropped);
  }
  const { binaryArgs, ignored } = buildPrintArgs({
    agentType: client,
    prompt: RUN_PROMPT_PLACEHOLDER,
    configuredArgs: getConfiguredAgentArgs(client, config),
    permFlags: getPermissionFlags(client, config),
    defaultFlags: getDefaultParamFlags(client, config),
    // A run has no more rights than the person gave this client: "default" is the mode that asks, and no flag of
    // ours answers for it.
    autoApprove: config.agent_permission_modes?.[client] !== "default",
    modelAlias: resolvePrintModelAlias(client, launch.model),
    requestedEffort: launch.effort,
    systemPrompt: defFlags?.systemPrompt,
    appendSystemPrompt: defFlags?.appendSystemPrompt,
    extraArgs: defFlags?.args,
  });
  for (const flag of ignored) warnings.push(`${client} does not support ${flag}; ignoring`);
  return { agent: client, agentBin: launchBinary(client), extraAgentArgs: binaryArgs, warnings };
}

/** The run's launch script. A shell script so the shell inside tmux does all
 *  quoting and expansion, rather than the daemon's exec shell expanding
 *  $(cat ...) after the prompt's quotes and newlines were already read.
 *
 *  A Claude run starts on the account every other codecast launch uses
 *  (`accountPrefix`, from launchAccountPrefix): the fleet store, which the
 *  daemon keeps on a live credential and moves on every account switch. A bare
 *  `claude` reads the machine's keychain login instead, which the daemon leaves
 *  alone and which can sit signed out for hours: every tr-1245 run from
 *  2026-10-03 19:39Z died on its first turn that way (ct-56748). */
export function buildRunScript(input: {
  agentType: "claude" | "codex" | "print";
  agentBin: string;
  extraAgentArgs: string[];
  promptFile: string;
  scriptFile: string;
  runSessionUuid?: string;
  accountPrefix?: string;
  /** Sourcing the managed provider keys, for the clients that read them (providerKeySourcePrefix). */
  providerKeyPrefix?: string;
}): string {
  const { agentType, agentBin, extraAgentArgs, promptFile, scriptFile, runSessionUuid } = input;
  const quote = (a: string) => `'${a.replace(/'/g, "'\\''")}'`;
  const quotedArgs = extraAgentArgs.map(quote).join(" ");
  // A client's own headless form carries the prompt where its table puts it: every argument is quoted but that one.
  const printArgs = extraAgentArgs.map((a) => (a === RUN_PROMPT_PLACEHOLDER ? `"$(cat ${promptFile})"` : quote(a))).join(" ");
  const agentInvocation = agentType === "codex"
    ? `${agentBin} "$(cat ${promptFile})" ${quotedArgs}`
    : agentType === "print"
      ? `${input.providerKeyPrefix ?? ""}${agentBin} ${printArgs}`
      : `${input.accountPrefix ?? ""}${agentBin} -p "$(cat ${promptFile})" ${quotedArgs}`;
  return [
    "#!/bin/bash",
    // A pinned launch that cannot read its credential exits, which must not leave the prompt and script behind.
    ...(input.accountPrefix?.includes("exit 1;") ? [`trap 'rm -f ${promptFile} ${scriptFile}' EXIT`] : []),
    "unset CLAUDECODE",
    // Another client may be running on this key (opencode on an Anthropic key): only Claude's and Codex's own
    // launches have always dropped it.
    ...(agentType === "print" ? [] : ["unset ANTHROPIC_API_KEY"]),
    // Hand the run's session UUID to the agent so a self-report via
    // `cast trigger complete` can link the run's conversation back to the task
    // (the agent's own session_id IS this UUID, assigned via --session-id above).
    ...(runSessionUuid ? [`export CODECAST_RUN_SESSION_UUID='${runSessionUuid}'`] : []),
    agentInvocation,
    `rm -f ${promptFile} ${scriptFile}`,
    "",
  ].join("\n");
}

export interface PreparedRunLaunch {
  launch: RunLaunch;
  scriptKind: "claude" | "codex" | "print";
  /** What the run launches on: the pin's account, or the fleet's when the trigger pins none (claude only). */
  account: TriggerRunAccount;
  /** Sourcing the managed provider keys the way a daemon session does, for opencode and pi: "" for the rest. */
  providerKeyPrefix: string;
}

/** A run's launch, settled in full before anything is written or started: the agent and its flags, and the account a
 *  claude run starts on. Throws, with the reason the trigger's log shows, for whatever cannot run as the trigger asks:
 *  an agent or pin the table refuses, a pin this machine no longer has, a client that is not installed. */
export async function prepareRunLaunch(
  task: any,
  config: Config,
  definition: AgentDefinitionSpec | undefined,
  warn: (msg: string) => void,
  deps: { pins?: PinDeps; which?: (bin: string) => string | null; providerKeys?: (client: LocalAgentClientId) => string } = {},
): Promise<PreparedRunLaunch> {
  const launch = buildRunLaunch(task, config, definition);
  const scriptKind = launch.agent === "claude" ? "claude" : launch.agent === "codex" ? "codex" : "print";
  let account: TriggerRunAccount = { prefix: "" };
  if (launch.agent === "claude") account = await resolveRunAccount(task, warn, deps.pins);
  else if (scriptKind === "print" && !(deps.which ?? ((bin: string) => whichBin(bin, agentSpawnPath())))(launch.agentBin)) {
    throw new Error(`${launch.agentBin} is not installed on this machine, so the ${launch.agent} run did not start`);
  }
  // A run of opencode or pi reads the keys codecast manages for them from a 0600 file, as a session the daemon starts does.
  const providerKeyPrefix = scriptKind === "print" ? (deps.providerKeys ?? ((client) => providerKeySourcePrefix(client, defaultConfigDir())))(launch.agent) : "";
  return { launch, scriptKind, account, providerKeyPrefix };
}
