// An agent's tab keeps its window arrangement to itself.
//
// The open tabs, the active one, each tab's split stage and the workspace
// frame (which slots are open: the dock's terminal, the context rail) are
// window arrangement, persisted per origin (IndexedDB meta keys, localStorage)
// and per account (the client_state doc and ui bag, which another window with
// none of its own adopts). Every `cast browser` tab runs in the person's own
// Chrome profile, so every agent testing on one origin shared those copies: a session that split the stage to
// test a pane left its columns there, the next agent's tab booted into them and
// added its own, and a fresh window of the person's could adopt the pile from
// the account. A driven tab (isAgentDrivenTab: its driver stamps it before the
// first script) now starts from a single pane and never writes its arrangement
// anywhere another window reads it. The workspace frame takes the same exemption
// a detached Electron tab window has (persistWorkspace, store/inboxStore).
import { isAgentDrivenTab } from "../lib/desktopHandoff";

export const WINDOW_ARRANGEMENT_KEYS: ReadonlySet<string> = new Set(["tabs", "activeTabId", "sidePanelSessionId"]);

export function keepsArrangementToItself(): boolean {
  return isAgentDrivenTab();
}

/** The patches a write-through may persist from this window. */
export function persistableFromThisTab<P extends { path: unknown }>(patches: P[]): P[] {
  if (!keepsArrangementToItself()) return patches;
  const keyOf = (p: P) => (Array.isArray(p.path) ? String(p.path[0]) : String(p.path).split("/").filter(Boolean)[0]);
  const kept = patches.filter((p) => !WINDOW_ARRANGEMENT_KEYS.has(keyOf(p)));
  return kept.length === patches.length ? patches : kept;
}

/** A cached or server copy with the arrangement removed, for a tab that keeps its own. */
export function withoutSharedArrangement<T extends Record<string, any> | null | undefined>(source: T): T {
  if (!source || !keepsArrangementToItself()) return source;
  if (![...WINDOW_ARRANGEMENT_KEYS].some((k) => k in source)) return source;
  const out: Record<string, any> = { ...source };
  for (const k of WINDOW_ARRANGEMENT_KEYS) delete out[k];
  return out as T;
}

/** The registry's field-to-table dispatch map as this tab may use it: in a
 *  driven tab the arrangement keys map to no table, so an action's patches
 *  are grouped (and its outbox row written) without them. Read per lookup,
 *  because a driver can announce itself after the store booted. */
export function dispatchFieldMapForThisTab<M extends Record<string, unknown>>(map: M): M {
  return new Proxy(map, {
    get(target, key, receiver) {
      if (typeof key === "string" && WINDOW_ARRANGEMENT_KEYS.has(key) && keepsArrangementToItself()) return undefined;
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      if (typeof key === "string" && WINDOW_ARRANGEMENT_KEYS.has(key) && keepsArrangementToItself()) return false;
      return Reflect.has(target, key);
    },
  });
}
