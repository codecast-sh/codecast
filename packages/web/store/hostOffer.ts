// The follower window's way to tell the sync host a write it holds: the tee each store offers its writes through while its window
// follows a host, and the plain row write built on it. A leaf of the store (no import of inboxStore), so a slice that is loaded
// while the store is still being defined can offer its writes (store syncReplication wires the tee and offers the rolled-back fields).
import type { ReplicationFollower } from "@platform/engine";

export type FollowerTee = ReplicationFollower["mutTee"];

// Keyed by the store's own tee setter (one per store).
export const followerTees = new WeakMap<object, FollowerTee>();

/**
 * A refused write that painted whole rows (a new row, a removed one, a singleton) rolled back by the engine, which tees no removal
 * and no whole-row restore: the host would keep the painted rows it mirrored, and no push is coming to move them, since the server
 * never changed. Tell the host what this window holds now for them, after its rollback ran (`ids` names rows of a collection, null a
 * singleton), as a plain write the host applies over its mirror. A no-op unless this window follows a host.
 */
export function offerRows(state: any, actionName: string, key: string, ids: readonly string[] | null): void {
  const followerTee = state?._setActionTee ? followerTees.get(state._setActionTee) : undefined;
  if (!followerTee) return;
  const patches: any[] = ids
    ? ids.map((id) => (state[key]?.[id] ? { op: "replace", path: [key, id], value: state[key][id] } : { op: "remove", path: [key, id] }))
    : [{ op: "replace", path: [key], value: state[key] }];
  if (patches.length > 0) followerTee(actionName, patches, state, {});
}

/**
 * `offerRows` for named fields of one row: this window's copy of the row can be older than the host's in every other field (the host
 * took a push this window has not yet), and a whole row would put those back. A no-op unless this window follows a host.
 */
export function offerFields(state: any, actionName: string, key: string, id: string, fields: readonly string[]): void {
  const followerTee = state?._setActionTee ? followerTees.get(state._setActionTee) : undefined;
  const row = state?.[key]?.[id];
  if (!followerTee || !row) return;
  const patches: any[] = fields.filter((field) => field in row).map((field) => ({ op: "replace", path: [key, id, field], value: row[field] }));
  if (patches.length > 0) followerTee(actionName, patches, state, {});
}
