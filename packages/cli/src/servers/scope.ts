// What one server may be told about this machine's folders and sessions.
//
// Every code path that sends a folder, a repository, a session id or what was
// derived from them asks one of these questions before it sends: is this
// folder the one my server's rules give to this server, is this session one
// that syncs here. There is one implementation of the answer. The daemon asks
// it of the router's live rules and ledger (boot.ts `hereScope`), a `cast`
// process asks it of the files on disk (`diskScope`), and a test asks it of
// plain values (`makeScope`). A machine with no extra server is `open`: every
// question is yes and nothing is read.
//
// A session no ledger line names belongs to the default server, as in the
// router. A folder under a rule that cannot take effect belongs to nobody.

import { defaultConfigDir } from "../config/configDir.js";
import { activeServer } from "./active.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER, folderIsRuled, resolveServerForFolder, type ServerRule } from "./rules.js";
import { readServerStore } from "./store.js";
import * as path from "node:path";

export type ScopeState = {
  /** The server this scope speaks for. */
  server: string;
  rules: readonly ServerRule[];
  /** The rules cannot take effect (an invalid store): every folder they cover is held back from every server. */
  held: boolean;
  /** The rules cannot be known (a servers.json that cannot be read): every folder, and every session no ledger line names, is held back from every server. */
  heldAll?: boolean;
  /** The server a session or conversation id is pinned to, or undefined when none is. */
  serverOfId: (id: string) => string | undefined;
  /** No extra server is stored: nothing is filtered. */
  open?: boolean;
};

export type Scope = {
  readonly server: string;
  readonly open: boolean;
  /** Whether `server` may be told about `folder`. A missing folder names nothing, so it may. */
  folder(folder: string | undefined): boolean;
  /** Whether a session or conversation id syncs to `server`. */
  session(id: string | undefined): boolean;
  /** The items whose folder `server` may be told about. */
  folders<T>(items: readonly T[], folderOf: (item: T) => string | undefined): T[];
  /** The items whose id syncs to `server`. */
  sessions<T>(items: readonly T[], idOf: (item: T) => string | undefined): T[];
};

export function makeScope(state: ScopeState): Scope {
  const open = state.open === true;
  const folder = (f: string | undefined): boolean => {
    if (open || !f) return true;
    if (state.heldAll) return false;
    if (state.held) return !folderIsRuled(state.rules, f);
    return resolveServerForFolder(state.rules, f) === state.server;
  };
  const session = (id: string | undefined): boolean => {
    if (open || !id) return true;
    const pinned = state.serverOfId(id);
    return pinned === undefined && state.heldAll ? false : (pinned ?? DEFAULT_SERVER) === state.server;
  };
  // Open hands the very list back, so a single-server machine's callers see what they always saw.
  function folders<T>(items: readonly T[], folderOf: (item: T) => string | undefined): T[] {
    return open ? (items as T[]) : items.filter((i) => folder(folderOf(i)));
  }
  function sessions<T>(items: readonly T[], idOf: (item: T) => string | undefined): T[] {
    return open ? (items as T[]) : items.filter((i) => session(idOf(i)));
  }
  return { server: state.server, open, folder, session, folders, sessions };
}

/** `diskScope` as one predicate over a session id and its folder. */
export function diskFilter(configDir?: string): (id: string, cwd?: string | null) => boolean {
  const scope = diskScope(configDir);
  return (id, cwd) => scope.session(id) && scope.folder(cwd ?? undefined);
}

/** The scope of this `cast` process as the files on disk say: its selected server (the default's when none), the stored rules and the ledger. */
export function diskScope(configDir: string = defaultConfigDir()): Scope {
  const server = activeServer.current?.name ?? DEFAULT_SERVER;
  const store = readServerStore(configDir);
  const ledger = new ServerLedger(path.join(configDir, LEDGER_FILE));
  // A session pinned to a server that is no longer stored is still that server's: the machine is open only when nothing is pinned elsewhere either.
  if (Object.keys(store.servers).length === 0 && store.problems.length === 0 && !ledger.hasExtraPins() && !ledger.unreadable) return makeScope({ server, rules: [], held: false, serverOfId: () => undefined, open: true });
  return makeScope({ server, rules: store.rules, held: store.problems.length > 0, heldAll: store.unreadable === true || ledger.unreadable !== undefined, serverOfId: (id) => ledger.serverOf(id) });
}
