export const CALLER_CWD_ENV = "CODECAST_CALLER_CWD";

const callerCwd = process.env[CALLER_CWD_ENV];
if (callerCwd !== undefined) {
  delete process.env[CALLER_CWD_ENV];
  if (callerCwd) process.chdir(callerCwd);
}

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
const execLine = (bunWord: string, dirWord: string, ...entryWord: string[]) => [`${CALLER_CWD_ENV}="$PWD"`, "exec", bunWord, "--no-env-file", "--cwd", dirWord, ...entryWord, '"$@"'].join(" ");

export function entryArgv(runtime: string, entry: string, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32" || !/(^|\/)bun$/.test(runtime)) return [runtime, entry];
  return ["/bin/sh", "-c", execLine('"$0"', '"${1%/*}"'), runtime, entry];
}

export function bunWrapperScript(bunWord: string, entry: string, preamble: string[] = []): string {
  return ["#!/bin/sh", ...preamble, execLine(bunWord, quote(entry.slice(0, entry.lastIndexOf("/")) || "/"), quote(entry)), ""].join("\n");
}

/** An argv as spawn's command and arguments. */
export const commandOf = (argv: string[]): [string, string[]] => [argv[0]!, argv.slice(1)];
