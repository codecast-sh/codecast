import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { noEnvFileArgs } from "./castInvocation.js";
import { entryArgv } from "./bunIsolation.js";
export { commandOf } from "./bunIsolation.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// This module's own extension says whether it runs from source (.ts) or a bundle (.js). Guessing
// from a dist/ or build/ directory missed host builds (~/.local/share/codecast/builds/cast-darwin-dist-X/),
// so every daemon re-exec there (browser reap, sim reap) ran a nonexistent index.ts.
const ext = path.extname(fileURLToPath(import.meta.url)) === ".js" ? ".js" : ".ts";

/**
 * How to run this same codecast build again with `argv`: the compiled binary
 * takes its verbs after `--`; a source or bundled run needs the right entry
 * script. `_daemon` is the daemon module and `_watchdog` has always been served
 * by the CLI module; anything else is a plain verb, so it runs the process
 * entry, which claims the cheap fast-path verbs before the CLI graph loads.
 */
export function selfExecInfo(...argv: string[]): { executablePath: string; args: string[] } {
  const execPath = process.execPath;
  const isBinary = !execPath.endsWith("/bun") && !execPath.endsWith("/node") && !execPath.includes("node_modules");
  if (isBinary) return { executablePath: execPath, args: ["--", ...argv] };
  const command = argv[0];
  let file = command === "_daemon" ? "daemon" : command === "_watchdog" ? "index" : "main";
  if (file === "main" && !fs.existsSync(path.resolve(here, file + ext))) file = "index";
  // Under bun a re-exec skips the caller's folder's .env (dp-5502). The daemon's own command is the exception: the
  // installed launcher must match it line for line (daemonLauncherMatchesCommand gates the watchdog refresh and the
  // daemon's self-upgrade), and every daemon runs from the filesystem root, where no project .env lives.
  const flag = command === "_daemon" ? [] : noEnvFileArgs(execPath);
  return { executablePath: execPath, args: [...flag, path.resolve(here, file + ext), ...argv] };
}

/**
 * This process's argv as commander is to read it: without the `--` a compiled build puts before its verbs
 * (selfExecInfo). Behind it commander takes every flag for a plain word, so a command would start without its options.
 */
export const commandArgv = (argv: readonly string[]): string[] => (argv[2] === "--" ? [...argv.slice(0, 2), ...argv.slice(3)] : [...argv]);

export function selfExecArgv(...argv: string[]): string[] {
  const { executablePath, args } = selfExecInfo(...argv);
  if (args[0] === "--") return [executablePath, ...args];
  const entry = args.findIndex((a) => !a.startsWith("--"));
  return [...entryArgv(executablePath, args[entry]!), ...args.slice(entry + 1)];
}

/** This process's own argv, run again under the same checkout isolation (a daemon replacing itself). */
export function selfArgv(): string[] {
  return [...entryArgv(process.execPath, process.argv[1]!), ...process.argv.slice(2)];
}
