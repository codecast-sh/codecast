// One line for every release cast installs on this machine, in installs.jsonl beside
// config.json: the version before and after, the command that installed it, why,
// and the process that ran the command. The daemon copies the line into its own
// log when it first runs the new version. The installer does not write
// daemon.log itself, because the watchdog reads that file's mtime as proof that
// the daemon runs, and the watchdog installs too. An install that does not go
// through cast (install.sh run by hand, npm, brew, an MDM) leaves no line.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HarnessCause } from "./harness.js";
import { execFileSync, execSync } from "./proc.js";
import { psCommandName } from "./processTable.js";

/** "automatic": nobody asked for it. "requested": asked for from codecast (the Update button, a remote reinstall). "command": a person or agent ran cast update or cast restart. */
export type InstallCause = "automatic" | "requested" | "command";

export interface InstallEntry {
  at: string;
  /** The version of the process that installed. */
  from: string;
  to: string;
  command: string;
  cause: InstallCause;
  /** The name of the process that started the command, never its arguments. */
  parent: string;
}

const installLogFile = (configDir: string) => path.join(configDir, "installs.jsonl");

/** The command's name and nothing after it: an update can run inside any command, and arguments hold messages and secrets. */
export function commandName(argv: readonly string[]): string {
  const first = argv[2] ?? "";
  return /^_?[a-z][a-z0-9-]*$/.test(first) ? `cast ${first}` : "cast";
}

/** Run one install and, when it succeeds, leave its line. */
export async function recordedInstall<T extends { success: boolean; version?: string }>(
  about: { configDir: string; from: string; cause: InstallCause; argv?: readonly string[]; parent?: string },
  run: () => Promise<T>,
): Promise<T> {
  // Before the install: the process that asked can be gone by the time the download is in.
  const parent = about.parent ?? (psCommandName(process.ppid)?.split("/").pop() || "unknown");
  const result = await run();
  if (!result.success) return result;
  const entry: InstallEntry = {
    at: new Date().toISOString(), from: about.from, to: result.version ?? "unknown",
    command: commandName(about.argv ?? process.argv), cause: about.cause, parent,
  };
  try {
    fs.appendFileSync(installLogFile(about.configDir), JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch { /* the install stands without its line */ }
  return result;
}

/** The version install.sh just put on this machine, asked of the binary itself; "unknown" when it does not answer. */
function scriptInstalledVersion(env: NodeJS.ProcessEnv): string {
  try {
    const binary = path.join(env.HOME || os.homedir(), ".local", "bin", "codecast");
    const out = execFileSync(binary, ["--version"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, env: { ...env, CODECAST_NO_AUTO_UPDATE: "1" } }) as string;
    return out.match(/\d+\.\d+\.\d+\S*/)?.[0] ?? "unknown";
  } catch {
    return "unknown";
  }
}

/** The remote reinstall: fetch install.sh, run it, leave its line. Throws, with no line, when either fails. The script is fetched whole first, because `curl | sh` exits 0 when curl fetched nothing. */
export async function reinstallFromScript(about: { configDir: string; from: string }, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await recordedInstall({ ...about, cause: "requested" }, async () => {
    execSync(`script=$(curl -fsSL --proto '=https' --proto-redir '=https' https://codecast.sh/install) && printf '%s\\n' "$script" | sh`, { timeout: 120_000, stdio: "ignore", env });
    return { success: true, version: scriptInstalledVersion(env) };
  });
}

/** The newest line, when it is the install that brought `version`. */
export function installOf(configDir: string, version: string): InstallEntry | null {
  try {
    const last = JSON.parse(fs.readFileSync(installLogFile(configDir), "utf-8").trimEnd().split("\n").at(-1)!) as InstallEntry;
    return last.to === version ? last : null;
  } catch {
    return null;
  }
}

export const formatInstall = (e: InstallEntry): string =>
  `v${e.from} -> v${e.to} at ${e.at} by \`${e.command}\` (${e.cause}), started by ${e.parent}`;

/** What the harness files refreshed for `version` say caused them. Automatic only when that install was. */
export function installHarnessCause(version: string, install: InstallEntry | null): HarnessCause {
  if (install?.cause === "automatic") return { why: `automatic update to v${version}`, automatic: true };
  const by = !install ? "source not recorded" : install.cause === "requested" ? "requested in codecast" : `by ${install.command}`;
  return { why: `update to v${version}, ${by}`, automatic: false };
}
