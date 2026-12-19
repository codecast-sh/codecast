// One session-store watcher per OpenCode profile. A profile is an XDG tree
// (opencodeProfileEnv.ts), so its OpenCode keeps its own database at
// <profile>/data/opencode/opencode.db, and the daemon reads it the way it reads
// the machine's: the same watcher, the same pass. This module only starts a watcher
// when the inventory finds a profile and stops it when the profile goes; the daemon
// loads it on demand, so a machine with no profile never loads it. Which store a
// session lives in is opencodeStorage.ts's registry. A profile's path never
// reaches a log line or an error: a store that cannot be read is named by the
// profile id alone, and the machine's own store and the other profiles go on syncing.

import * as path from "path";
import {
  OpencodeStorageWatcher,
  opencodeStoreHost,
  registerOpencodeStore,
  rememberOpencodeStore,
  unregisterOpencodeStore,
} from "./opencodeStorage.js";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";

/** The watcher of one profile's store. Its errors are re-raised without the original message, which can name the store's path. */
class ProfileStoreWatcher extends OpencodeStorageWatcher {
  constructor(dbPath: string, private readonly profileId: string) {
    super(dbPath);
  }

  override emit(event: string | symbol, ...args: any[]): boolean {
    if (event === "error") return super.emit("error", new Error(`opencode profile "${this.profileId}" session store could not be read`));
    return super.emit(event as "session", ...(args as [any]));
  }
}

const running = new Map<string, { dbPath: string; watcher: OpencodeStorageWatcher; unregister: () => void }>();

/** Where a profile's OpenCode keeps its sessions. Never set OPENCODE_DB for a profile, so this is the default name. */
export const opencodeProfileDbPath = (id: string): string => path.join(opencodeProfileDirs(id).data, "opencode", "opencode.db");

/** Start a watcher for each profile id not yet watched and stop the watcher of each that is gone. The host (the
 *  daemon) wires a new watcher to the sync pass and starts it. With no host, in any process but the daemon, nothing is watched. */
export function reconcileOpencodeProfileStores(
  ids: string[],
  host: { register(watcher: OpencodeStorageWatcher): void | (() => void); log(line: string): void } | null = opencodeStoreHost(),
): void {
  if (!host) return;
  const { register, log } = host;
  const wanted = new Set(ids);
  for (const [id, store] of running) {
    if (wanted.has(id)) continue;
    stopStore(store, true);
    running.delete(id);
    log(`OpenCode profile "${id}" store no longer watched`);
  }
  for (const id of wanted) {
    if (running.has(id)) continue;
    const dbPath = opencodeProfileDbPath(id);
    try {
      const watcher = new ProfileStoreWatcher(dbPath, id);
      registerOpencodeStore(dbPath, id);
      // Ahead of the sync pass's own listener, so a read with no event already finds the session's store.
      watcher.on("session", (event) => rememberOpencodeStore(event.sessionId, dbPath));
      const unregister = register(watcher);
      running.set(id, { dbPath, watcher, unregister: unregister ?? (() => {}) });
    } catch {
      unregisterOpencodeStore(dbPath);
      running.delete(id);
      log(`OpenCode profile "${id}" store could not be watched`);
    }
  }
}

/** `removed`: the profile is gone from the inventory, so the sessions it held are kept as a removed profile's. */
function stopStore(store: { dbPath: string; watcher: OpencodeStorageWatcher; unregister: () => void }, removed = false): void {
  store.watcher.stop();
  store.unregister(); // out of the daemon's watcher list, and its retry registry released
  unregisterOpencodeStore(store.dbPath, removed);
}

/** Stop every profile watcher: for tests, and a daemon that is shutting down. */
export function stopOpencodeProfileStores(): void {
  for (const [id, store] of running) {
    stopStore(store);
    running.delete(id);
  }
}
