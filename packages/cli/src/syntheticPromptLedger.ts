import { existsSync, readFileSync } from "node:fs";
import { atomicWriteFile } from "./atomicWrite.js";

/** A map that calls `changed` after each write. */
export class LedgerMap<V> extends Map<string, V> {
  changed?: () => void;
  override set(key: string, value: V): this {
    super.set(key, value);
    this.changed?.();
    return this;
  }
  override delete(key: string): boolean {
    const had = super.delete(key);
    if (had) this.changed?.();
    return had;
  }
}

const KEEP = 1000;

/** Keeps the cards the daemon scraped off terminals across a restart: which
 *  one stands open per session, and how often each was closed. Without it a
 *  dialog closed while the daemon was down leaves its card open for good, and
 *  one shown again afterwards reuses the id of a card that is already
 *  answered. A file that will not read starts empty. */
export function keepSyntheticPrompts(file: string, open: LedgerMap<string>, closed: LedgerMap<number>, log: (line: string) => void): void {
  try {
    const kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    for (const [session, uuid] of kept.open ?? []) if (!open.has(session)) open.set(session, uuid);
    for (const [uuid, times] of kept.closed ?? []) if (!closed.has(uuid)) closed.set(uuid, times);
  } catch (err) {
    log(`Could not read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const save = () => {
    try {
      atomicWriteFile(file, JSON.stringify({ open: [...open].slice(-KEEP), closed: [...closed].slice(-KEEP) }), { mode: 0o600 });
    } catch (err) {
      log(`Could not write ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  open.changed = save;
  closed.changed = save;
}
