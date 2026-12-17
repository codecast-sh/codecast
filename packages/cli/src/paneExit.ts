import * as fs from "fs";

/** The last line of a launch log once its pane's command has exited: `<mark> <exit code> <seconds>`. */
export const RUNNER_EXIT_MARK = "codecast-runner-exit";

/** The wrapper's $0, which its pane's start command names: a pane started with it ends with its command. */
export const PANE_WRAPPER = "codecast-run";

/** How a pane's command ended, from the launch log paneCommand wrote; null while it runs, or when none was logged. */
export function readPaneExit(log: string): { code: number; seconds: number; stderr: string[] } | null {
  let lines: string[];
  try { lines = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean); } catch { return null; }
  const last = lines[lines.length - 1] ?? "";
  if (!last.startsWith(`${RUNNER_EXIT_MARK} `)) return null;
  const [, code, seconds] = last.split(" ");
  return { code: Number(code), seconds: Number(seconds), stderr: lines.slice(0, -1) };
}

/** The launch log of a tmux call whose pane runs its command through the wrapper (paneCommand), else null. */
export function paneLogOf(args: string[]): string | null {
  const i = args.indexOf(PANE_WRAPPER);
  return i > 0 && args[i - 2] === "-c" ? args[i + 1] ?? null : null;
}
