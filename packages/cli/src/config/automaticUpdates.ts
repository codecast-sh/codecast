// Whether this machine may install a release nobody asked for. A forced release (the fleet's or a team's minimum
// version) does not read this: the daemon installs it on every machine that can replace its own binary.

import * as fs from "node:fs";
import type { Config } from "./types.js";
import { applyManagedPolicy } from "./managedPolicy.js";

/** "unreadable" counts as off everywhere: a person may have turned updates off in the file we could not read. */
export type AutomaticUpdates = "on" | "off" | "unreadable";

/**
 * Read from the settings file itself. The config readers answer null for a
 * missing file, a broken one and a token that does not decrypt alike, and only
 * the first of those means the default, on.
 */
export function automaticUpdates(configFile: string): AutomaticUpdates {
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
