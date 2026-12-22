// Typing a launch line into a fresh tmux pane's interactive shell, intact.
//
// Agent panes start an interactive login shell and type the agent's launch line
// into it, because agents depend on what that shell sets up: PATH from the rc
// files, nvm and version managers, and the variables people export there (API
// keys, Bedrock and proxy settings) that agents and their hooks read. The
// daemon also reads the shape that leaves behind: the agent is the shell's one
// child, and a pane back at its shell is an agent that exited.
//
// Typed blind, the line raced the shell's startup. Keys typed while the rc
// files run wait in the terminal's input queue, and anything in the rc files
// that reads a key takes the first of them: oh-my-zsh's "Would you like to
// update? [Y/n]" read the `.` of `. '<launch script>'`, the shell ran the
// script as a program, and the agent never started (ct-105899, 2026-12-05).
//
// So the line goes in only once a line editor is reading keys, it is checked on
// the screen before Enter, and a line the shell did not take whole is cleared
// and typed again. A line editor (zle, readline, fish) takes the terminal out
// of canonical mode while it waits for input; an rc file still running leaves
// it canonical, and the terminal itself echoes typed keys then, so a check made
// in that state would read the terminal's echo of keys nobody has consumed yet.

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { shellQuote } from "./shellQuote.js";
import { execFile } from "./proc.js";
import { agentLaunchLine } from "./shellQuote.js";
import { tmuxLiteralArg } from "./tmuxPaste.js";
import { TmuxDeliveryUncertainError } from "./tmuxDeliveryJournal.js";

/** Source long commands from a private, self-removing script to fit the terminal line buffer. */
export function paneLaunchLine(command: string, dir: string): string {
  if (Buffer.byteLength(command) <= PANE_TYPED_LINE_MAX) return command;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${randomUUID()}.sh`);
  fs.writeFileSync(file, `rm -f ${shellQuote(file)}\n${command}\n`, { mode: 0o600 });
  return `. ${shellQuote(file)}`;
}
const PANE_TYPED_LINE_MAX = 512;

/** Runs one tmux command and resolves to its stdout. */
export type PaneTmux = (args: string[]) => Promise<string>;

export interface PaneLaunchDeps {
  tmux: PaneTmux;
  /** Whether a program is reading the terminal `tty` key by key (not canonical); null when it cannot be read. */
  readsKeys?: (tty: string) => Promise<boolean | null>;
  pause?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface PaneLaunchTiming {
  /** How long the shell may take to reach its line editor before the line is typed anyway. */
  readyMs: number;
  /** How long the screen must hold still before it is read as the shell's answer. */
  settleMs: number;
  /** How long one typed line may take to show whole. */
  typedMs: number;
  /** Lines typed before the launch is given up. */
  attempts: number;
  pollMs: number;
}

export const PANE_LAUNCH_TIMING: PaneLaunchTiming = { readyMs: 30_000, settleMs: 400, typedMs: 5_000, attempts: 3, pollMs: 100 };

/** The error a launch the shell would not take ends in. */
export const LAUNCH_NOT_TAKEN = "LAUNCH_NOT_TAKEN";

/** `stty -a` output: true when canonical input is off, false when on, null when it does not say. */
export function sttyReadsKeys(stty: string): boolean | null {
  if (/(^|[\s;])-icanon(?=[\s;]|$)/.test(stty)) return true;
  if (/(^|[\s;])icanon(?=[\s;]|$)/.test(stty)) return false;
  return null;
}

/** The terminal mode of `tty`, read with stty (Linux and macOS both read the terminal on stdin). */
export function ttyReadsKeys(tty: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", 'exec stty -a <"$1"', "sh", tty], { timeout: 3000, killSignal: "SIGKILL" }, (err, stdout) => {
      resolve(err ? null : sttyReadsKeys(String(stdout)));
    });
  });
}

/** The line the cursor sits on: the last non-blank line of a joined capture. */
export function promptLine(capture: string): string {
  const lines = capture.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim()) return lines[i];
  return "";
}

interface PaneLook { screen: string; readsKeys: boolean | null }

/**
 * Type `line` into the shell in `target` and press Enter, once the shell shows
 * it whole on its prompt line. Throws LAUNCH_NOT_TAKEN when it never does.
 */
export async function typeLineIntoShell(target: string, line: string, deps: PaneLaunchDeps, timing: PaneLaunchTiming = PANE_LAUNCH_TIMING): Promise<void> {
  line = agentLaunchLine(line);
  const pause = deps.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const readsKeys = deps.readsKeys ?? ttyReadsKeys;
  const tty = (await deps.tmux(["display-message", "-p", "-t", target, "#{pane_tty}"]).catch(() => "")).trim();
  const look = async (): Promise<PaneLook> => ({
    screen: await deps.tmux(["capture-pane", "-p", "-J", "-t", target]).catch(() => ""),
    readsKeys: tty ? await readsKeys(tty) : null,
  });
  // Polls until `done` has held over an unchanged screen for settleMs, or the budget runs out.
  const settle = async (budgetMs: number, done: (l: PaneLook) => boolean): Promise<PaneLook | null> => {
    const end = now() + budgetMs;
    let held: { screen: string; since: number } | null = null;
    for (;;) {
      const l = await look();
      if (done(l)) {
        if (!held || held.screen !== l.screen) held = { screen: l.screen, since: now() };
        else if (now() - held.since >= timing.settleMs) return l;
      } else held = null;
      if (now() >= end) return null;
      await pause(timing.pollMs);
    }
  };

  // A shell that never leaves canonical mode at its prompt (sh with no line
  // editor) is typed into once the budget is spent, and checked on its echo.
  const editor = (await settle(timing.readyMs, (l) => l.readsKeys === true)) !== null;
  const whole = (l: PaneLook) => (!editor || l.readsKeys === true) && promptLine(l.screen).includes(line);
  let last = "";
  for (let attempt = 1; attempt <= timing.attempts; attempt++) {
    await deps.tmux(["send-keys", "-t", target, "-l", tmuxLiteralArg(line)]);
    const shown = await settle(timing.typedMs, whole);
    if (shown) {
      await deps.tmux(["send-keys", "-t", target, "Enter"]);
      return;
    }
    last = promptLine((await look()).screen);
    // Something took part of the line (a startup prompt read a key) or none of
    // it showed. Clear what the editor holds and type it again once it is back
    // at a quiet prompt. Ctrl-U clears the line in zle, readline and fish, and
    // drops canonical-mode typeahead too.
    await deps.tmux(["send-keys", "-t", target, "C-e", "C-u"]);
    await settle(timing.typedMs, (l) => !editor || l.readsKeys === true);
  }
  throw new Error(`${LAUNCH_NOT_TAKEN}: the shell in ${target} did not show the launch line whole after ${timing.attempts} tries (prompt line: ${last.trim().slice(0, 200)})`);
}

/** Login shells tmux reports as the foreground command once an agent exits. */
export const EXITED_AGENT_SHELLS = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh", "tcsh", "csh"]);

/** Whether an inject failed because no agent process was anywhere in the pane's tree (SESSION_EXITED), wrapped for a delivery or not. */
export function injectFoundNoAgent(err: unknown): boolean {
  const message = err instanceof TmuxDeliveryUncertainError ? err.wrappedMessage : err instanceof Error ? err.message : String(err);
  return /^SESSION_EXITED:/.test(message ?? "");
}

/**
 * Why a kill that takes a whole tmux session must not run on it: one pane nobody
 * is attached to is the only session a kill may take (a person working there, or
 * a pane they added, goes with it). The dead-pane reaper and a delivery's
 * dead-pane close share this rule.
 */
export function wholeSessionKillBlock(p: { windows: number; panes: number; attached: number }): "multi-pane" | "attached" | null {
  if (p.windows !== 1 || p.panes !== 1) return "multi-pane";
  return p.attached > 0 ? "attached" : null;
}

/**
 * The shell a started pane is back at when a delivery's inject found it dead,
 * with why its session must stay (wholeSessionKillBlock), else null. Dead means
 * the inject found no agent process anywhere in the pane's tree and the pane's
 * foreground is its shell: the launch line failed (a startup prompt ate its
 * first key and the shell ran the launch script as a program, ct-105899) or the
 * agent exited. A delivery wraps that inject failure as a verdict that keeps the
 * pane, which suits a booting agent: so for 55 minutes every retry went back
 * into the same dead window and read its old error again. An agent still
 * booting is in the tree, so its pane stays. It reads the pane the inject went
 * to (`<session>:0.0`), not whichever pane is active.
 */
export async function deadStartedPaneShell(err: unknown, session: string, tmux: PaneTmux): Promise<{ shell: string; keep: string | null } | null> {
  if (!injectFoundNoAgent(err)) return null;
  let facts: string[];
  try {
    facts = (await tmux(["display-message", "-p", "-t", `${session}:0.0`, "#{pane_current_command}|#{session_windows}|#{window_panes}|#{session_attached}"])).trim().split("|");
  } catch {
    return null;
  }
  const [shell = "", windows, panes, attached] = facts;
  if (!EXITED_AGENT_SHELLS.has(shell.replace(/^-/, ""))) return null;
  return { shell, keep: wholeSessionKillBlock({ windows: Number(windows), panes: Number(panes), attached: Number(attached) }) };
}
