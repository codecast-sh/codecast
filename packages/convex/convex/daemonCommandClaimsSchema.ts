// The lease on a BROADCAST daemon command, one row per (command, device).
//
// An untargeted command (kill_session, an admin restart) runs on every machine
// on the account, so its lease is per device (lib/daemonCommandClaim.ts). Kept
// on the command row, every machine's daemon wrote the same document within
// milliseconds of the insert: the writes conflicted until Convex gave up, and
// each write replaced the previous device's hold, so a second daemon on that
// device saw the command as free. Here each device writes only its own row.
//
// Rows live only as long as the command can still be offered: the claim
// mutation deletes its device's rows once they pass the command TTL.

import { defineTable } from "convex/server";
import { v } from "convex/values";

export const daemonCommandClaimTables = {
  daemon_command_claims: defineTable({
    user_id: v.id("users"),
    command_id: v.id("daemon_commands"),
    device_id: v.string(),
    boot_id: v.string(),
    claimed_at: v.number(),
  })
    .index("by_command_device", ["command_id", "device_id"])
    .index("by_user_device_claimed", ["user_id", "device_id", "claimed_at"]),
};
