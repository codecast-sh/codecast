// Whether this machine may install a release nobody asked for. A forced release (the fleet's or a team's minimum
// version) does not read the switch: the daemon installs it on every machine that can replace its own binary
// (forcedUpdateRefusal has the two exceptions).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { osUserHome } from "../agentEnv.js";
import type { Config } from "./types.js";
import { applyManagedPolicy } from "./managedPolicy.js";

/**
 * "unreadable" counts as off everywhere: a person may have turned updates off in the file we could not read.
 * So does "other-home": $HOME is not the home folder of the user cast runs as.
 */
export type AutomaticUpdates = "on" | "off" | "unreadable" | "other-home";

const homeHere = () => process.env.HOME || os.homedir();

/**
 * Read from the settings file itself. The config readers answer null for a
 * missing file, a broken one and a token that does not decrypt alike, and only
 * the first of those means the default, on.
 *
 * An update replaces the program and restarts the daemon for everyone who
 * uses this install, so the settings in the user's own home count too, and a
 * process given another HOME installs nothing: a test with a made-up one saw no
 * settings there, took that for on, and updated a shared machine whose owner had
 * turned updates off (2026-12-28).
 */
export function automaticUpdates(configFile: string, home = homeHere(), userHome = osUserHome()): AutomaticUpdates {
  const here = settingIn(configFile);
  if (here !== "on" || !userHome) return here;
  const theirs = settingIn(path.join(userHome, ".codecast", "config.json"));
  if (theirs !== "on") return theirs;
  return inAnotherHome(home, userHome) ? "other-home" : "on";
}

/** Whether $HOME is a folder other than the home of the user cast runs as: a test's, or somebody else's. */
export const inAnotherHome = (home = homeHere(), userHome = osUserHome()): boolean => !!userHome && real(home) !== real(userHome);

/** Why this process installs no forced release either, or null. The machine's own daemon, in the user's own home, installs it for everyone. */
export function forcedUpdateRefusal(managed: boolean, otherHome = inAnotherHome()): string | null {
  if (managed) return "installed by the organization's MDM, so waiting for a newer Codecast.pkg";
  return otherHome ? "HOME is not the user's home folder, so the daemon in that home installs it" : null;
}

/** Why cast does not update itself, for the line that says so. */
export function updatesOffReason(why: Exclude<AutomaticUpdates, "on">, configFile: string): string {
  if (why === "off") return "Automatic updates are off";
  if (why === "other-home") return `HOME is ${homeHere()}, which is not your home folder, so automatic updates count as off`;
  return `${configFile} could not be read, so automatic updates count as off`;
}

function real(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
}

function settingIn(configFile: string): "on" | "off" | "unreadable" {
  let config: Config = {} as Config;
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf-8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unreadable";
    config = parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return "unreadable";
  }
  return applyManagedPolicy(config).auto_update === false ? "off" : "on";
}
