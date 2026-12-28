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
    // hold_off_at and the person's highest seq then. The last switch by hand also says who, from which machine and why.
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
    // First written while a hold was on or switched off, and not changed since: what a hold still passes on.
    is_new: v.optional(v.boolean()),
    // The path has an open entry in data_sync_held.
    on_hold: v.optional(v.boolean()),
  })
    .index("by_user_folder_rel", ["user_id", "folder", "rel"])
    .index("by_user_seq", ["user_id", "seq"])
    .index("by_user_new", ["user_id", "is_new", "seq"])
    .index("by_user_sha", ["user_id", "sha256"]),

  // What a hold kept back: each deletion and changed version a machine
  // committed while it was on, and each server version a commit replaced after
  // it was switched off (`replaced`). Nothing carries these out.
  // The list has no upper limit and does not count toward the 2 GiB a person
  // may sync. Its growth is bounded per file by the hourly cap (holdVersion)
  // and visible through heldTotals. A limit that made commit throw would stop
  // new files as well.
  data_sync_held: defineTable({
    user_id: v.id("users"),
    folder: v.string(),
    rel: v.string(),
    sha256: v.string(),
    size: v.number(),
    mtime: v.number(),
    deleted: v.boolean(),
    storage_id: v.optional(v.id("_storage")),
    device_id: v.optional(v.string()),
    // When the version it holds was committed.
    at: v.number(),
    // When the entry was made. Never moves, so a version that takes an entry's place does not extend its hour.
    window_at: v.number(),
    // A deletion whose file came back: shown, no longer open.
    lapsed_at: v.optional(v.number()),
    // The server's own version, kept because a commit replaced it. Waits for nothing.
    replaced: v.optional(v.boolean()),
  })
    .index("by_user_path", ["user_id", "folder", "rel", "device_id"])
    .index("by_user_sha", ["user_id", "sha256"])
    .index("by_user_at", ["user_id", "at"]),
};
