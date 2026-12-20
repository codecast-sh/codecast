// Whether a server may be told about a folder, read from the rules stored now.
//
// For code that has a folder and no router in hand (a repo icon, a stable
// context read, a vault mirror, a data sync pass). The daemon's own calls go
// through the router, which holds the rules it started with. Both answer with
// the same scope (scope.ts).

import * as path from "node:path";
import { originOf } from "@codecast/shared/contracts/accessHeaders";
import { defaultConfigDir } from "../config/configDir.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER, folderIsRuled, resolveServerForFolder } from "./rules.js";
import { diskScope } from "./scope.js";
import { readServerStore } from "./store.js";

/** True when the server this process speaks for (the default's, unless `cast` selected another) may be told about the folder. */
export function folderIsServedHere(folder: string | undefined, configDir: string = defaultConfigDir()): boolean {
  return diskScope(configDir).folder(folder);
}

/**
 * True when `convexUrl`, the server a call is about to go to, is the server
 * the rules give `folder` to. A call that carries a folder (a stable context
 * read for a working directory) goes only to that folder's server, whatever
 * config the caller holds.
 */
export function addressServesFolder(convexUrl: string | undefined, folder: string | undefined, configDir: string = defaultConfigDir()): boolean {
  if (!folder) return true;
  const store = readServerStore(configDir);
  if (Object.keys(store.servers).length === 0 && store.problems.length === 0) return true;
  if (store.unreadable) return false;
  if (store.problems.length > 0) return !folderIsRuled(store.rules, folder);
  const origin = convexUrl ? originOf(convexUrl) : undefined;
  const addressed = Object.entries(store.servers).find(([, s]) => originOf(s.url) === origin)?.[0] ?? DEFAULT_SERVER;
  return resolveServerForFolder(store.rules, folder) === addressed;
}

/**
 * Why a feature that exists on the default server only cannot take this
 * conversation or folder, or null when it can. A cloud host, a cloud start or a
 * home mirror belongs to the default server's account, so work that syncs to
 * another server is refused with that server's name instead of being sent to
 * the default one.
 */
export function refusalForOtherServer(what: { conversationId?: string; folder?: string }, feature: string, configDir: string = defaultConfigDir()): string | null {
  const scope = diskScope(configDir);
  if (scope.open) return null;
  const store = readServerStore(configDir);
  if (what.conversationId && !scope.session(what.conversationId)) {
    const server = new ServerLedger(path.join(configDir, LEDGER_FILE)).serverOf(what.conversationId) ?? DEFAULT_SERVER;
    return `conversation ${what.conversationId.slice(0, 12)} syncs to server ${server}, and ${feature} belong to the default server, so it is not sent there. One session, one server: cast server ls`;
  }
  if (what.folder && !scope.folder(what.folder)) {
    const owner = store.unreadable ? "a server file that cannot be read" : store.problems.length > 0 ? "a server whose rules cannot be applied" : `server ${resolveServerForFolder(store.rules, what.folder)}`;
    return `${what.folder} is set to ${owner}, and ${feature} belong to the default server, so it is not sent there. Rules: cast server rule ls`;
  }
  return null;
}
