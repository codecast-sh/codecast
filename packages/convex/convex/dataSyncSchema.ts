// Data sync: folders outside any repo that a person's machines share, such as
// a tool's local data dir (eval freezes under ~/.local/share/codecast/evals).
// A repo declares them in .codecast/workspace.toml ([host] data); every daemon
// of that person keeps its copy level with this index (dataSync.ts). Personal
// by construction: a row is one person's file and carries no team routing.
// Spliced into schema.ts as `...dataSyncTables`.
import { defineTable } from "convex/server";
import { v } from "convex/values";

export const dataSyncTables = {
  // A folder every machine of this person syncs, by its path under $HOME.
  data_folders: defineTable({
    user_id: v.id("users"),
    path: v.string(),
    // The repo whose manifest declared it, for `cast data` to show.
    declared_by: v.optional(v.string()),
    // Live bytes of this folder's files, held against the per-person quota.
    bytes: v.number(),
    files: v.number(),
    created_at: v.number(),
    updated_at: v.number(),
    // The hold (lib/dataSyncHold.ts), the same on all of a person's rows. On: hold_since. Switched off by hand:
    // hold_off_at and the person's highest seq then. The last switch by hand also says who, from which machine and why;
    // every switch is in data_sync_switches.
    hold_since: v.optional(v.number()),
    hold_on_by: v.optional(v.id("users")),
    hold_off_at: v.optional(v.number()),
    hold_off_by: v.optional(v.id("users")),
    hold_off_seq: v.optional(v.number()),
    hold_device: v.optional(v.string()),
    hold_reason: v.optional(v.string()),
    // This folder's rows in data_sync_held and the bytes they name, lapsed and replaced ones included.
    held_entries: v.optional(v.number()),
    held_bytes: v.optional(v.number()),
    // When the person was last told that a machine replaced versions from before the hold ended (lib/dataSyncNotice.ts). On one of their rows.
    replaced_told_at: v.optional(v.number()),
  }).index("by_user_path", ["user_id", "path"]),

  // One file of a synced folder, at its newest version. A deletion stays as a
  // tombstone so every machine learns of it.
  data_files: defineTable({
    user_id: v.id("users"),
    folder: v.string(),
    rel: v.string(),
    sha256: v.string(),
    size: v.number(),
    // The writer's modification time, which settles a file both sides changed.
    mtime: v.number(),
    deleted: v.boolean(),
    storage_id: v.optional(v.id("_storage")),
    device_id: v.optional(v.string()),
    // Strictly increasing per person: a machine reads every change past the last one it saw.
    seq: v.number(),
    // The seq at which the row was new: first written while a hold was on or switched off, and not changed since. A hold
    // still passes the row on, but only while this equals seq (isNewRow): code that does not know the field gives the row
    // a new seq when it rewrites it, and the row stops being new by that alone.
    new_seq: v.optional(v.number()),
    // The path has an open entry in data_sync_held.
    on_hold: v.optional(v.boolean()),
  })
    .index("by_user_folder_rel", ["user_id", "folder", "rel"])
    .index("by_user_seq", ["user_id", "seq"])
    .index("by_user_live_new_seq", ["user_id", "deleted", "new_seq"])
    .index("by_user_sha", ["user_id", "sha256"]),

  // What a hold kept back: each deletion and changed version a machine
  // committed while it was on, and each server version a commit replaced after
  // it was switched off. Only a pick carries one out (dataSyncPicks.ts).
  // The list has no upper limit and does not count toward the 2 GiB a person
  // may sync. Its growth is bounded per file by the hourly cap (holdVersion)
  // and visible through heldTotals. A limit that made commit throw would stop
  // new files as well. So would a read that grows with the list, so a commit
  // reads it only through an index range that ends at the row it needs.
  data_sync_held: defineTable({
    user_id: v.id("users"),
    folder: v.string(),
    rel: v.string(),
    sha256: v.string(),
    size: v.number(),
    mtime: v.number(),
    // "replaced" is the server's own version, kept because a commit took its place. It waits for nothing.
    kind: v.union(v.literal("deleted"), v.literal("changed"), v.literal("replaced")),
    storage_id: v.optional(v.id("_storage")),
    device_id: v.optional(v.string()),
    // When the version it holds was committed.
    at: v.number(),
    // When the entry was made. Never moves, so a version that takes an entry's place does not extend its hour.
    window_at: v.number(),
    // No longer open, but still shown: a deletion whose file came back on the machine that deleted it, or an entry somebody decided.
    lapsed_at: v.optional(v.number()),
    // A pick: the entry's version was applied, or the shared one kept. When, from which machine and why.
    decided_as: v.optional(v.union(v.literal("held"), v.literal("shared"))),
    decided_at: v.optional(v.number()),
    decided_from: v.optional(v.string()),
    decided_reason: v.optional(v.string()),
  })
    .index("by_user_path_device", ["user_id", "folder", "rel", "device_id", "kind"])
    .index("by_user_path_open", ["user_id", "folder", "rel", "kind", "lapsed_at", "device_id"])
    .index("by_user_sha", ["user_id", "sha256", "storage_id"])
    .index("by_user_at", ["user_id", "at"]),

  // Every time a person's hold went on or off, oldest first by `at`. The folder rows carry only where it stands now.
  data_sync_switches: defineTable({
    user_id: v.id("users"),
    on: v.boolean(),
    at: v.number(),
    // "hand": setHold. "reservation": a machine was kept for its records, and the hold was written onto the folders.
    how: v.union(v.literal("hand"), v.literal("reservation")),
    device: v.optional(v.string()),
    reason: v.optional(v.string()),
    // Off only: the person's highest seq then.
    seq: v.optional(v.number()),
  }).index("by_user_at", ["user_id", "at"]),
};
