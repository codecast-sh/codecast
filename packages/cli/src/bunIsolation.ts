export const CALLER_CWD_ENV = "CODECAST_CALLER_CWD";

const callerCwd = process.env[CALLER_CWD_ENV];
if (callerCwd !== undefined) {
  delete process.env[CALLER_CWD_ENV];
  if (callerCwd) process.chdir(callerCwd);
}

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** An argv as one shell command line: a word the shell would change (an `sh -c` script, a path with a space) is single-quoted. */
export const shellWords = (argv: string[]): string => argv.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : quote(w))).join(" ");
const execLine = (bunWord: string, dirWord: string, ...entryWord: string[]) => [`${CALLER_CWD_ENV}="$PWD"`, "exec", bunWord, "--no-env-file", "--cwd", dirWord, ...entryWord, '"$@"'].join(" ");

/** Whether `runtime` (argv[0]) is bun, whose `.env` and bunfig autoload need turning off; node, the npm dist's runtime, has neither. */
export function isBunRuntime(runtime: string): boolean {
  return /^bun(-debug)?(\.exe)?$/i.test(runtime.split(/[\\/]/).pop() ?? "");
}

export function entryArgv(runtime: string, entry: string, platform: NodeJS.Platform = process.platform): string[] {
  if (!isBunRuntime(runtime)) return [runtime, entry];
  if (platform === "win32") return [runtime, "--no-env-file", entry];
  return ["/bin/sh", "-c", execLine('"$0"', '"${1%/*}"'), runtime, entry];
}

export function bunWrapperScript(bunWord: string, entry: string, preamble: string[] = []): string {
  return ["#!/bin/sh", ...preamble, execLine(bunWord, quote(entry.slice(0, entry.lastIndexOf("/")) || "/"), quote(entry)), ""].join("\n");
}

/** An argv as spawn's command and arguments. */
export const commandOf = (argv: string[]): [string, string[]] => [argv[0]!, argv.slice(1)];
