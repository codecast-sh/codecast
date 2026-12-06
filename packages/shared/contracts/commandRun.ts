// A step only the person may take, asked as a permission (`cast decide --run`):
// the card is the agent's plain question, answered Yes or Not now, with the
// terminal line as a small fallback at the bottom. A person's Yes runs the
// `cast` command it carries on the session's machine, outside the session, so
// it is the person's act; the output comes back to the asking session as the
// answer. Shared by the CLI (parse on ask), the server (validate, settle,
// deliver), the daemon (run) and the apps (render, gate the Run press).

import { approvesSecretRead } from "./secrets";
import { shellArg, shellWords } from "./shellWords";
import { APPROVAL_ANSWERS } from "./approvalAnswers";
import { deviceDisplayName, type DeviceNameSource } from "./deviceName";

/** The answers are an approval's, so every surface draws the card as one. */
export const RUN_OPTION = APPROVAL_ANSWERS.approve;
export const SKIP_OPTION = APPROVAL_ANSWERS.decline;
export const RUN_OPTIONS: ReadonlyArray<{ label: string }> = [{ label: RUN_OPTION }, { label: SKIP_OPTION }];

/** The line a person at a terminal types instead of pressing Yes: the command, in the folder it runs in. */
export function fallbackLine(run: Pick<CommandRun, "argv" | "cwd">): string {
  return run.cwd ? `cd ${shellArg(run.cwd)} && ${commandLine(run.argv)}` : commandLine(run.argv);
}

/** waiting: on the card. queued: approved, sent to the machine. running: the machine took it. done/failed: it exited (failed = nonzero, or it could not start). skipped: a person chose Don't run, or the card closed unanswered. */
export type CommandRunState = "waiting" | "queued" | "running" | "done" | "failed" | "skipped";

export interface CommandRun {
  /** The words after `cast`, exactly as the machine runs them. */
  argv: string[];
  state: CommandRunState;
  /** The machine that runs it: the asking session's, or the one `--on` named (resolveRunDevice). */
  device_id?: string;
  /** Where it runs: the asking session's project folder, so workspace and repo resolve as they would for the agent. */
  cwd?: string;
  exit_code?: number;
  /** Combined stdout and stderr, the tail when long (MAX_RUN_OUTPUT). */
  output?: string;
  /** When the state last moved. */
  at?: number;
}

const MAX_ARGS = 64;
const MAX_CHARS = 8000;
export const MAX_RUN_OUTPUT = 6000;
/** How long the machine lets a run go before it stops it. */
export const RUN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * `--on laptop`: the person's own computer rather than the session's machine.
 * From a cloud host session that is the laptop managing the host (the one
 * holding its Chrome link and its ssh keys); from a laptop session, itself.
 */
export const RUN_ON_LAPTOP = "laptop";

/**
 * The line an agent runs to have its person take a step only they may take:
 * a Yes card in the conversation that runs `command` as theirs (on `on`, when
 * given). Every hint that would otherwise tell a person to type a cast
 * command hands the agent this instead.
 */
export function askToRun(question: string, command: string, on?: string): string {
  return `cast decide ${shellArg(question)} --run ${shellArg(command)}${on ? ` --on ${on}` : ""}`;
}

/** The words of `line` as a run's argv, or why it cannot be one. Takes the line an agent would have pasted for the person (`cast …`, `! cast …`). */
export function parseRunCommand(line: string): { argv: string[] } | { error: string } {
  const words = shellWords(line.trim());
  while (words[0] === "!") words.shift();
  if (words[0] === "cast" || words[0] === "codecast") words.shift();
  if (!words.length) return { error: "--run needs the cast command to run, like \"cast role authority @ads --grant '[...]'\"" };
  if (words.some((w) => w === "|" || w === ";" || w === "&" || /^\d*[<>]/.test(w))) return { error: "--run is one cast command: no pipes, chains or redirects" };
  if (words.includes("-")) return { error: "--run has no stdin: write the value inline instead of '-'" };
  if (words[0] === "decide") return { error: "--run cannot ask for another cast decide" };
  if (words.length > MAX_ARGS || words.join(" ").length > MAX_CHARS) return { error: `--run is at most ${MAX_ARGS} words and ${MAX_CHARS} characters` };
  return { argv: words };
}

/** The command as the card shows it and a person would type it. */
export function commandLine(argv: readonly string[]): string {
  return ["cast", ...argv.map(shellArg)].join(" ");
}

/** Whether option `index` of `decision` runs its command. */
export function approvesCommandRun(decision: { run?: unknown; options: readonly { label: string }[] }, index: number): boolean {
  return !!decision.run && decision.options[index]?.label === RUN_OPTION;
}

/** Whether pressing option `index` is an act only the person may take: it approves an Ask first read or runs a command. Such a press stays held in a tab an agent drives. */
export function approvesPersonsAct(decision: { category?: string; run?: unknown; options: readonly { label: string }[] }, index: number): boolean {
  return approvesSecretRead(decision, index) || approvesCommandRun(decision, index);
}

/** Whether pressing option `index` confirms with Touch ID first: it runs a command, or approves a read of secrets one of which has Touch ID on (`touch_id`). */
export function approveNeedsPresence(decision: { category?: string; run?: unknown; touch_id?: boolean; options: readonly { label: string }[] }, index: number): boolean {
  return approvesCommandRun(decision, index) || (!!decision.touch_id && approvesSecretRead(decision, index));
}

/** The tail of a run's output, at most MAX_RUN_OUTPUT characters. */
export function clipRunOutput(output: string): string {
  const trimmed = output.trim();
  return trimmed.length <= MAX_RUN_OUTPUT ? trimmed : `…${trimmed.slice(-MAX_RUN_OUTPUT)}`;
}

/** Whether a delivered run result (runResultText) says the command succeeded: the record of a Yes reads its answer's detail when the decision row is gone. */
export function runResultOk(detail: string | undefined): boolean {
  return /^Ran `.*`: exit 0\./.test(detail?.split("\n")[0] ?? "");
}

/** Where an answered permission ask stands, as its record in the conversation shows it. */
export type PermissionOutcome = "running" | "done" | "failed" | "declined";

/** The record an answer leaves in the conversation: read from its decision's run when the row is at hand, else from the answer itself (the server's result rides after its tag). Null when the answer is not a permission ask's. */
export function permissionRecord(
  answer: { question?: string; answer: string; detail?: string },
  run: Pick<CommandRun, "state" | "output"> | undefined,
): { question: string; outcome: PermissionOutcome; output?: string } | null {
  const question = answer.question ?? "";
  const byState: Partial<Record<CommandRunState, PermissionOutcome>> = { queued: "running", running: "running", done: "done", failed: "failed", skipped: "declined" };
  const fromRow = run ? byState[run.state] : undefined;
  if (fromRow) return { question, outcome: fromRow, ...(fromRow === "failed" && run?.output ? { output: run.output } : {}) };
  if (answer.answer !== RUN_OPTION || !answer.detail?.startsWith("Ran ")) return null;
  if (runResultOk(answer.detail)) return { question, outcome: "done" };
  const output = answer.detail.split("\n").slice(1).join("\n").replace(/^\s*```\n?|\n?```\s*$/g, "").trim();
  return { question, outcome: "failed", ...(output ? { output } : {}) };
}

/** What the asking session reads after its answer's tag once the run ends: the command, its exit, and its output. */
export function runResultText(run: { argv: readonly string[]; exit_code?: number; output?: string; state: CommandRunState }): string {
  const head = run.state === "done" ? `Ran \`${commandLine(run.argv)}\`: exit 0.` : `Ran \`${commandLine(run.argv)}\`: it failed${run.exit_code !== undefined ? ` (exit ${run.exit_code})` : ""}.`;
  const out = run.output?.trim();
  return out ? `${head}\n\n\`\`\`\n${out}\n\`\`\`` : head;
}

/** What an answered permission ask's record says, on every surface. */
export const PERMISSION_LABEL: Record<PermissionOutcome, string> = {
  running: "Running",
  done: "Done",
  failed: "Didn't go through",
  declined: "Not now",
};

/** A machine whose heartbeat is older than this reads as offline: a run sent to it waits there. A live daemon beats about once a minute. */
export const RUN_MACHINE_QUIET_MS = 3 * 60_000;

export type RunMachine = { name: string; offline: boolean };

/**
 * Where a permission ask runs, when that is not the session's own machine
 * (`--on laptop` from a cloud host): the person says Yes to something on that
 * machine, so the card and its record name it, and say when it is offline.
 * Null when it runs on the session's machine, or the machine is unknown.
 */
export function runMachine(
  run: Pick<CommandRun, "device_id"> | undefined,
  ownDeviceId: string | null | undefined,
  roster: ReadonlyArray<DeviceNameSource & { device_id: string; last_seen: number }> | undefined,
  now: number,
): RunMachine | null {
  const target = run?.device_id;
  if (!target || (ownDeviceId && ownDeviceId === target)) return null;
  const m = roster?.find((r) => r.device_id === target);
  return m ? { name: deviceDisplayName(m), offline: now - m.last_seen > RUN_MACHINE_QUIET_MS } : null;
}

/** The record's words for an outcome: the machine when it ran elsewhere, and a wait when it is queued on a machine that is offline. */
export function permissionStatus(outcome: PermissionOutcome, machine: RunMachine | null, queued: boolean): { label: string; waiting: boolean } {
  if (outcome === "running" && queued && machine?.offline) return { label: `Waiting for ${machine.name} to come online`, waiting: true };
  const base = PERMISSION_LABEL[outcome];
  const label = machine && outcome !== "declined" ? `${base} on ${machine.name}` : base;
  return { label: outcome === "running" ? `${label}…` : label, waiting: false };
}

