// The launch script of a scheduled run (taskScheduler.ts).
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
  agentType: "claude" | "codex";
  agentBin: string;
  extraAgentArgs: string[];
  promptFile: string;
  scriptFile: string;
  runSessionUuid?: string;
  accountPrefix?: string;
  /** Variables the run's agent starts with (a run of a session without memory: its switches). */
  env?: Record<string, string>;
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
    ...Object.entries(input.env ?? {}).map(([k, v]) => `export ${k}='${v}'`),
    agentInvocation,
    `rm -f ${promptFile} ${scriptFile}`,
    "",
  ].join("\n");
}
