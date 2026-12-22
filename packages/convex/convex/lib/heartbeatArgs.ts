import { v } from "convex/values";
import type { FunctionArgs } from "convex/server";
import type { api } from "../_generated/api";
import { ccAccountsArgValidator } from "../ccAccountsShared";
import { cloudAgentBlocksValidator, deviceSettingsValidator, modelInventoryValidator } from "../deviceSettingsShared";
import { distributionValidator, updateStatusValidator } from "./deviceUpdate";
import { tailnetValidator } from "./heartbeatTailnet";
import { knownFields } from "./knownFields";
import { lineSlotsValidator } from "./lineSlotsValidator";

/** What a daemon's beat may carry (users.daemonHeartbeat). */
export const daemonHeartbeatArgs = {
  api_token: v.string(),
  version: v.string(),
  platform: v.string(),
  pid: v.number(),
  autostart_enabled: v.optional(v.boolean()),
  has_tmux: v.optional(v.boolean()),
  // Random per daemon process. Identifies WHICH daemon on a device is asking,
  // so a command another daemon already claimed is not handed out twice. Never
  // stored on the devices row: it changes on every restart, and the roster
  // change detector would then churn on every bounce.
  boot_id: v.optional(v.string()),
  local_project_roots: v.optional(v.array(v.string())),
  pending_sync_count: v.optional(v.number()),
  oldest_pending_ms: v.optional(v.number()),
  pending_sync_messages: v.optional(v.number()),
  pending_sync_conversations: v.optional(v.number()),
  sync_no_progress_ms: v.optional(v.number()),
  daemon_started_at: v.optional(v.number()),
  loop_freeze_ms: v.optional(v.number()),
  // The loop freeze budget: blocked ms over the trailing hour, the worst
  // single freeze, and the stacks it was in. These live on the device row
  // only. Their twins on the user doc keep whatever the last machine to beat
  // wrote, which would mask one machine's trouble behind another's beats.
  loop_freeze_1h_ms: v.optional(v.number()),
  loop_freeze_max_ms: v.optional(v.number()),
  loop_freeze_top: v.optional(v.string()),
  // Device identity (remote/device.ts). When present, upsert a per-device
  // row so multiple machines don't clobber each other's project roots.
  device_id: v.optional(v.string()),
  device_label: v.optional(v.string()),
  // The machine's own hostname, kept apart from the overridable device_label.
  // Seeds the SSH-host placeholder in Settings → Devices; never becomes an
  // ssh target on its own (see devices.ssh_host).
  device_hostname: v.optional(v.string()),
  wsl_distro: v.optional(v.string()),
  is_remote_device: v.optional(v.boolean()),
  // Time since the last keyboard/mouse event on that machine (macOS-only;
  // absent elsewhere and from pre-presence daemons). Anchored to the SERVER
  // clock below so a skewed daemon clock can't manufacture presence.
  input_idle_ms: v.optional(v.number()),
  // devices.line_slots: absent changes nothing, an empty list leaves the pool.
  line_slots: v.optional(lineSlotsValidator),
  // Git-plane health per repo (gitPlane.ts) — metadata only, mirrors the
  // devices.git_plane schema field.
  git_plane: v.optional(v.array(v.object({
    root: v.string(),
    origin: v.optional(v.string()),
    origin_ok: v.boolean(),
    fetch_ok: v.optional(v.boolean()),
    ahead: v.optional(v.number()),
    behind: v.optional(v.number()),
    branch: v.optional(v.string()),
    fetched_at: v.optional(v.number()),
    repaired_from: v.optional(v.string()),
    needs_access: v.optional(v.boolean()),
    identity: v.optional(v.string()),
    error: v.optional(v.string()),
  }))),
  // The device's PUBLIC git key — see schema devices.git_pubkey.
  git_pubkey: v.optional(v.string()),
  // CC account inventory (names/emails/tiers, never tokens) for the switcher.
  cc_accounts: v.optional(ccAccountsArgValidator),
  // DEPRECATED: old daemons still send the machine-wide Codex snapshot;
  // accepted (and stored as-is) until the fleet is on codex_accounts.
  codex_usage: v.optional(v.any()),
  // Codex account inventory (names/emails/plans + usage, never tokens) —
  // same shape as cc_accounts.
  codex_accounts: v.optional(ccAccountsArgValidator),
  // Managed-provider-key metadata (pl-207): device ECDH public key (not secret)
  // + which providers have a key here (ids only, never the keys).
  provider_key_pubkey: v.optional(v.string()),
  managed_provider_ids: v.optional(v.array(v.string())),
  // What keeps this machine from reading each cloud agent provider (schema devices.cloud_agent_blocks).
  cloud_agent_blocks: v.optional(cloudAgentBlocksValidator),
  // Installed agent-feature snippets (by slug) + stable mode on this device.
  settings: v.optional(deviceSettingsValidator),
  // A newer release the daemon could update to; "" once it checked and found
  // none, absent before its first check (and from older daemons).
  update_available: v.optional(v.string()),
  // The newest update request the daemon read the release manifest for (0:
  // none yet), so its cached "" never answers a request made after that
  // answer (lib/deviceUpdate.ts). Absent from older daemons.
  update_checked_for: v.optional(v.number()),
  // Self update (lib/deviceUpdate.ts): can this install replace its binary,
  // how it was installed, and its run for the row's update request.
  can_self_update: v.optional(v.boolean()),
  distribution: v.optional(distributionValidator),
  update_status: v.optional(updateStatusValidator),
  // Live model inventory for dynamic clients (opencode/pi) — the daemon sends
  // it only when its hash changes.
  model_inventory: v.optional(modelInventoryValidator),
  // The daemon runs on a team machine: its marker's key and the Linux user
  // it runs as (teamHosts.linkTeamHostBeat).
  team_host: v.optional(v.object({ key: v.string(), linux_user: v.string() })),
  // This machine's place on a running tailnet; null when it is on none.
  tailnet: v.optional(v.union(v.null(), tailnetValidator)),
};

const beatValidator = v.object(daemonHeartbeatArgs);

/**
 * A beat as this server can take it. A daemon ahead of the server (a release
 * that landed first, or one run from a working tree) names fields the server
 * does not know yet, and refusing the beat for one makes a live machine read
 * offline and stop getting its commands (prod, 2026-12-22, `can_switch` in
 * codex_accounts). The rest of the beat lands, and the log names what was left out.
 */
export function heartbeatArgsFor(beat: Record<string, unknown>): FunctionArgs<typeof api.users.daemonHeartbeat> {
  const dropped = new Set<string>();
  const known = knownFields(beatValidator, beat, dropped);
  if (dropped.size > 0) {
    const device = typeof beat.device_id === "string" ? beat.device_id.slice(0, 8) : "an unnamed device";
    console.warn(`[heartbeat] ${device} (cast ${String(beat.version)}) sent fields this server does not know, left out: ${[...dropped].join(", ").slice(0, 300)}`);
  }
  return known as FunctionArgs<typeof api.users.daemonHeartbeat>;
}
