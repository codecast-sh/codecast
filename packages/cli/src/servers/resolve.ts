// Whether the default server may be told about a folder, read from the rules
// stored now.
//
// For code that has a folder and no router in hand (a repo icon). The daemon's
// own calls go through the router, which holds the rules it started with.

import { defaultConfigDir } from "../config/configDir.js";
import { DEFAULT_SERVER, folderIsRuled, resolveServerForFolder } from "./rules.js";
import { readServerStore } from "./store.js";

/** True when no rule gives the folder to another server. Rules that cannot take effect give every folder they cover to nobody. */
export function folderIsDefaults(folder: string, configDir: string = defaultConfigDir()): boolean {
  const store = readServerStore(configDir);
  if (store.problems.length > 0) return !folderIsRuled(store.rules, folder);
  return resolveServerForFolder(store.rules, folder) === DEFAULT_SERVER;
}
