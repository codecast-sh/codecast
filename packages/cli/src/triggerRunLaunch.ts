// How a trigger's run is launched: the agent's binary and flags, and the script that starts it in tmux.
import * as crypto from "crypto";
import { type Config, getAgentArgs } from "./config/types.js";
import { appendModelEffortFlags, resolvePrintModelAlias } from "./launchCommand.js";
import { SAFE_MODE_DENY_RULES, SAFE_MODE_MANDATE, definitionLaunchFlags } from "./agentLaunch.js";
import { resolveAgentLaunch, type AgentDefinitionSpec } from "@codecast/shared/contracts";

// SAFE_MODE_MANDATE and SAFE_MODE_DENY_RULES live in agentLaunch.ts so a
// read only agent definition and a --safe trigger share one fence.

/** The binary and flags a spawned run launches with. Pure — the safe-mode
 *  fences, the configured args, the per-trigger model pin and the session id
 *  are all decided here, so they are testable without tmux or a real agent. */
export function buildRunLaunch(
  task: any,
  config: Config,
  definition?: AgentDefinitionSpec,
): { agentBin: string; extraAgentArgs: string[]; runSessionUuid?: string } {
  // `cast trigger add --as`: the definition picks the client, model and effort
  // unless the trigger pinned them; its tool policy and prompt are appended
  // below through the same flags safe mode uses.
  const launch = resolveAgentLaunch(definition, {
    agent: task.agent_type === "codex" ? "codex" : task.agent_type ? "claude" : undefined,
    model: task.model || undefined,
  }, "claude");
  const agentType = launch.agent === "codex" ? "codex" : "claude";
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
  return { agentBin, extraAgentArgs, runSessionUuid };
}

/** The run's launch script. A shell script so the shell inside tmux does all quoting and expansion, rather than the
 *  daemon's exec shell expanding $(cat ...) after the prompt's quotes and newlines were already read.
 *  A Claude run starts on the account every other codecast launch uses (`accountPrefix`, from launchAccountPrefix): the
 *  fleet store, which the daemon keeps on a live credential and moves on every account switch. A bare `claude` reads the
 *  machine's keychain login instead, which can sit signed out for hours: every tr-1245 run from 2026-10-03 19:39Z died
 *  on its first turn that way (ct-56748). */
export function buildRunScript(input: {
  agentType: "claude" | "codex";
  agentBin: string;
  extraAgentArgs: string[];
  promptFile: string;
  scriptFile: string;
  runSessionUuid?: string;
  accountPrefix?: string;
}): string {
  const { agentType, agentBin, extraAgentArgs, promptFile, scriptFile, runSessionUuid } = input;
  const quotedArgs = extraAgentArgs.map(a => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
  const agentInvocation = agentType === "codex"
    ? `${agentBin} "$(cat ${promptFile})" ${quotedArgs}`
    : `${input.accountPrefix ?? ""}${agentBin} -p "$(cat ${promptFile})" ${quotedArgs}`;
  return [
    "#!/bin/bash",
    "unset CLAUDECODE",
    "unset ANTHROPIC_API_KEY",
    // Hand the run's session UUID to the agent so a self-report via
    // `cast trigger complete` can link the run's conversation back to the task
    // (the agent's own session_id IS this UUID, assigned via --session-id above).
    ...(runSessionUuid ? [`export CODECAST_RUN_SESSION_UUID='${runSessionUuid}'`] : []),
    agentInvocation,
    `rm -f ${promptFile} ${scriptFile}`,
    "",
  ].join("\n");
}
