import { emitSyncWake } from "../hooks/syncWake";
import { REPLICATED_STORE_KEYS } from "./clientSyncRegistry";
import type { RecentVisit } from "./recentVisitsList";

/**
 * How long the boot loader waits for the disk. A read behind another window's open write waits as long as that window
 * keeps it, and one that stopped running keeps it for ever: every window opened after it stayed on the loader (Dec 31).
 * Past this the app opens on live data, as it does when the disk fails, and what the disk holds joins it when it comes.
 */
export const DISK_WAIT_MS = 8_000;

/**
 * How long opening one conversation waits for its saved messages before it asks the server. The same held write stops
 * this read, and without a limit the conversation stayed empty with the server a second away.
 */
export const DISK_READ_MS = 3_000;

/** The read's own answer, or `otherwise()` once `ms` have passed without one. The read goes on. */
export function answerWithin<T>(read: Promise<T>, ms: number, otherwise: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(otherwise()), ms); });
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

/** One boot's wait. `early`: the app opened before the disk answered. `marks`: the sync marks that came with its rows. */
export type DiskWait = { early: boolean; marks?: Record<string, any> };

type State = { tabs: Array<{ id: string }>; syncRole: "host" | "follower"; syncMeta: Record<string, any>; syncLogFloorEpoch: number };

/**
 * What a disk that answered late may still bring. The window is in use, so its open tab and side panel stay. A synced
 * follower has the host's whole slice, and a row only the disk has is one the host let go. The marks go last (below).
 */
export function lateDiskKeys(keys: readonly string[], s: State): string[] {
  return keys.filter((key) => key !== "syncMeta" && key !== "sidePanelSessionId"
    && !(key === "activeTabId" && s.tabs.length > 0)
    && !(s.syncRole === "follower" && (REPLICATED_STORE_KEYS as readonly string[]).includes(key)));
}

/** A person's own list joins what the window started meanwhile, where any other list only fills an empty slot. */
export function lateDiskList(key: string, saved: any, open: any): any[] | null {
  if (!Array.isArray(saved) || !Array.isArray(open) || !open.length) return null;
  const without = (field: string) => { const held = new Set(open.map((row) => row[field])); return saved.filter((row) => !held.has(row?.[field])); };
  if (key === "tabs") return [...without("path"), ...open];
  if (key === "recentVisits") return [...open as RecentVisit[], ...without("key")];
  return null;
}

/**
 * The rows are in: the marks they were saved with replace the ones this window stamped at the log's head without them,
 * so the log replays everything since the disk was written, deletes included, and the floors are cut again over the
 * joined rows, once the scopes are stamped afresh. A follower's marks are its host's.
 */
export function takeLateDiskMarks(wait: DiskWait, store: { getState: () => State; setState: (patch: any) => void }): void {
  const s = store.getState();
  if (!wait.early || !wait.marks || s.syncRole === "follower") return;
  store.setState({ syncMeta: wait.marks, syncLogScopeStamps: {}, syncLogFloorEpoch: s.syncLogFloorEpoch + 1 });
  emitSyncWake();
}
