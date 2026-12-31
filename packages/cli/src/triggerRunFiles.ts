/**
 * The two scratch files a trigger run starts from: its prompt and its launch script. The script reads the prompt and
 * removes both before the agent starts, so no way the run can end leaves them behind. What is left is a run whose
 * script never got that far (its start failed, its pane or the daemon died first), and clearStoppedRunFiles takes
 * those. On a held machine (workspace/recordHold.ts) nothing here is deleted.
 */

import * as fs from "fs";
import * as path from "path";
import { LOCAL_AGENT_CLIENTS } from "@codecast/shared/contracts";
import { shellWord } from "@codecast/shared/contracts/checkouts";
import { snapshotProcessTableAsync } from "./processTable.js";
import { agentTempDir, writeAgentTempFile } from "./tempFiles.js";
import { isTmuxSessionMissingError, tmuxRunAsync } from "./tmux.js";
import { dropRecordFile, mayDelete } from "./workspace/recordHold.js";

const KIND = "tasks";
const FILE = /^codecast-task-(.+)\.(?:txt|sh)$/;
const names = (taskId: string) => ({ prompt: `codecast-task-${taskId}.txt`, script: `codecast-task-${taskId}.sh` });

/** The tmux session a trigger's run starts in. */
export const runTmuxSession = (agentType: string, taskId: string): string => `ct-${agentType}-${taskId}`;

/** Where the prompt goes in the argv of a client run: the script puts what it read from the prompt file there. */
export const RUN_PROMPT_PLACEHOLDER = "@@codecast-run-prompt@@";

/** The run's launch script. A shell script so the shell inside tmux does all quoting and expansion, rather than the
 *  daemon's exec shell expanding $(cat ...) after the prompt's quotes and newlines were already read.
 *  A Claude run starts on the account every other codecast launch uses (`accountPrefix`, from launchAccountPrefix): the
 *  fleet store, which the daemon keeps on a live credential and moves on every account switch. A bare `claude` reads the
 *  machine's keychain login instead, which can sit signed out for hours: every tr-1245 run from 2026-10-03 19:39Z died
 *  on its first turn that way (ct-56748). */
export function buildRunScript(input: {
  /** "print": another client's own headless form, whose argv carries the prompt at RUN_PROMPT_PLACEHOLDER. */
  agentType: "claude" | "codex" | "print";
  agentBin: string;
  extraAgentArgs: string[];
  promptFile: string;
  scriptFile: string;
  runSessionUuid?: string;
  accountPrefix?: string;
  /** Sourcing the managed provider keys, for the clients that read them (providerKeySourcePrefix). */
  providerKeyPrefix?: string;
  /** Variables the run's agent starts with (a run of a session without memory: its switches). */
  env?: Record<string, string>;
}): string {
  const { agentType, agentBin, extraAgentArgs, promptFile, scriptFile, runSessionUuid } = input;
  const quotedArgs = extraAgentArgs.map((a) => (agentType === "print" && a === RUN_PROMPT_PLACEHOLDER ? '"$run_prompt"' : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
  return [
    "#!/bin/bash",
    "unset CLAUDECODE",
    // Another client may be running on this key (opencode on an Anthropic key): only Claude's and Codex's own
    // launches have always dropped it.
    ...(agentType === "print" ? [] : ["unset ANTHROPIC_API_KEY"]),
    // Hand the run's session UUID to the agent so a self-report via
    // `cast trigger complete` can link the run's conversation back to the task
    // (the agent's own session_id IS this UUID, assigned via --session-id above).
    ...(runSessionUuid ? [`export CODECAST_RUN_SESSION_UUID='${runSessionUuid}'`] : []),
    ...Object.entries(input.env ?? {}).map(([k, v]) => `export ${k}='${v}'`),
    `run_prompt="$(cat ${shellWord(promptFile)})"`,
    // Bash keeps the script it is reading open, so it may go too.
    ...(mayDelete(promptFile) ? [`rm -f ${shellWord(promptFile)} ${shellWord(scriptFile)}`] : []),
    agentType === "codex" ? `${agentBin} "$run_prompt" ${quotedArgs}`
      : agentType === "print" ? `${input.providerKeyPrefix ?? ""}${agentBin} ${quotedArgs}`
      : `${input.accountPrefix ?? ""}${agentBin} -p "$run_prompt" ${quotedArgs}`,
    "",
  ].join("\n");
}

/** Write a run's prompt and launch script, and return the script's path. An earlier run's files of the same name are
 *  taken away first and not written over: its shell may still be reading them, and a held machine sets them aside. */
export function writeRunFiles(taskId: string, prompt: string, run: Omit<Parameters<typeof buildRunScript>[0], "promptFile" | "scriptFile">): string {
  const dir = agentTempDir(KIND);
  const { prompt: promptName, script } = names(taskId);
  for (const name of [promptName, script]) dropRecordFile(path.join(dir, name), "prompts");
  const promptFile = writeAgentTempFile(KIND, promptName, prompt);
  return writeAgentTempFile(KIND, script, buildRunScript({ ...run, promptFile, scriptFile: path.join(dir, script) }), 0o700);
}

/** A run's prompt on its own, for a run that is no pane (codexTriggerRun): kept until its first message is queued, so a
 *  restart in between can still send it. The files of a run that is over go as any run's do (removeRunFiles). */
export function writeRunPrompt(taskId: string, prompt: string): void {
  const { prompt: promptName } = names(taskId);
  dropRecordFile(path.join(agentTempDir(KIND), promptName), "prompts");
  writeAgentTempFile(KIND, promptName, prompt);
}

/** The prompt writeRunPrompt kept, or undefined when it is gone. */
export function readRunPrompt(taskId: string): string | undefined {
  try {
    return fs.readFileSync(path.join(agentTempDir(KIND), names(taskId).prompt), "utf8");
  } catch {
    return undefined;
  }
}

/** Remove the files of a run that did not start. */
export function removeRunFiles(taskId: string): void {
  for (const name of Object.values(names(taskId))) {
    const file = path.join(agentTempDir(KIND), name);
    try {
      if (mayDelete(file)) fs.rmSync(file, { force: true });
    } catch { /* the sweep by age takes it */ }
  }
}

/**
 * Remove the files of every run that is over. A run counts as alive while its tmux session exists, while a process
 * runs its script or its agent session, while tmux or the process table cannot say, and while `busy` says this
 * scheduler has it. Returns how many runs were cleared.
 */
export async function clearStoppedRunFiles(
  busy: (taskId: string) => boolean,
  { processes = snapshotProcessTableAsync, tmux = tmuxRunAsync }: { processes?: typeof snapshotProcessTableAsync; tmux?: typeof tmuxRunAsync } = {},
): Promise<number> {
  const dir = agentTempDir(KIND);
  if (!mayDelete(dir)) return 0;
  const ids = new Set(fs.readdirSync(dir).flatMap((name) => FILE.exec(name)?.[1] ?? []).filter((id) => !busy(id)));
  if (!ids.size) return 0;
  const table = await processes();
  // Under load a listing can come back empty or short: one without this process in it says nothing.
  if (!table.some((p) => p.pid === process.pid)) return 0;
  let cleared = 0;
  for (const id of ids) {
    const { script } = names(id);
    const uuid = runUuid(path.join(dir, script));
    if (table.some((p) => p.command.includes(script) || (uuid && p.command.includes(uuid)))) continue;
    if (!(await sessionsGone(id, tmux)) || busy(id)) continue;
    removeRunFiles(id);
    cleared++;
  }
  return cleared;
}

function runUuid(script: string): string | undefined {
  try {
    return /CODECAST_RUN_SESSION_UUID='([^']+)'/.exec(fs.readFileSync(script, "utf-8"))?.[1];
  } catch {
    return undefined;
  }
}

async function sessionsGone(taskId: string, tmux: typeof tmuxRunAsync): Promise<boolean> {
  for (const agent of Object.keys(LOCAL_AGENT_CLIENTS)) {
    const session = await tmux(["has-session", "-t", runTmuxSession(agent, taskId)]);
    if (session.status === 0 || !isTmuxSessionMissingError(session)) return false;
  }
  return true;
}
