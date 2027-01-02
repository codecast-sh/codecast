// What a daemon heartbeat may carry, and how one compares with the stored device
// row. users.daemonHeartbeat skips the device write when a beat says nothing new
// and last_seen is still fresh, so a false "unchanged" here silently drops a real
// device update.
import { v } from "convex/values";
import { ccAccountsArgValidator } from "../ccAccountsShared";
import { cloudAgentBlocksValidator, deviceSettingsValidator, modelInventoryValidator } from "../deviceSettingsShared";
import { distributionValidator, updateStatusValidator } from "./deviceUpdate";
import { tailnetValidator } from "./heartbeatTailnet";
import { lineSlotsValidator } from "./lineSlotsValidator";

/** The arguments of users.daemonHeartbeat; lib/knownBeat.ts reads them to leave out what this server does not know. */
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
  // absent elsewhere and from pre-presence daemons). The handler anchors it to
  // the SERVER clock so a skewed daemon clock can't manufacture presence.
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
    push_ok: v.optional(v.boolean()),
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
  // The agent CLIs installed on this machine (schema devices.agent_clis).
  agent_clis: v.optional(v.array(v.string())),
  // An OpenCode store here has neither generation's tables (schema devices.opencode_store_unreadable). False clears it.
  opencode_store_unreadable: v.optional(v.boolean()),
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
  // The daemon keeps a session on its trigger's pin (schema devices.run_pins).
  run_pins: v.optional(v.boolean()),
  // Live model inventory for dynamic clients (opencode/pi) — the daemon sends
  // it only when its hash changes.
  model_inventory: v.optional(modelInventoryValidator),
  // The daemon runs on a team machine: its marker's key and the Linux user
  // it runs as (teamHosts.linkTeamHostBeat).
  team_host: v.optional(v.object({ key: v.string(), linux_user: v.string() })),
  // This machine's place on a running tailnet; null when it is on none.
  tailnet: v.optional(v.union(v.null(), tailnetValidator)),
  // True when this desktop's local Chrome extension bridge is live and paired.
  browser_bridge_ready: v.optional(v.boolean()),
  // True when the user turned off peer browser driving on this desktop.
  peer_browser_off: v.optional(v.boolean()),
  // Shared team host device ids explicitly opted in on this desktop.
  peer_browser_allowed_devices: v.optional(v.array(v.string())),
};

/**
 * Did a heartbeat field actually change? A device row carries small arrays and
 * records (settings, cc_accounts, local_project_roots, git_plane), so identity
 * alone reports a change on every beat; compare their content instead. The order of
 * an object's keys is not content: a stored row comes back with them sorted.
 */
export function sameHeartbeatValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((v, i) => sameHeartbeatValue(v, (b as unknown[])[i]));
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return Object.keys(x).every((k) => sameHeartbeatValue(x[k], y[k])) && Object.keys(y).every((k) => k in x || y[k] === undefined);
}

// last_input_at is `now` minus the idle time the daemon measured a moment
// earlier, so it drifts by a second or so on every beat even when nobody has
// touched the machine. Compared exactly it would report a change on every beat
// and the throttle below would never fire. Input since the last beat moves it by
// seconds at least, because beats are 30s apart.
const INPUT_AT_TOLERANCE_MS = 5 * 1000;

// The sync queue and loop load as the daemon measures them on each beat. Two of
// them are ages (oldest_pending_ms, sync_no_progress_ms) and the counts move
// with every message a busy machine syncs, so compared exactly they made every
// beat and every 10s command poll a device write: 4 writes a second across the
// fleet on 2026-12-15, each re-running every subscription that reads devices.
// They follow the user doc's rule instead: a flip between zero and non-zero
// (a queue that just backed up or drained, a loop that just started or stopped
// freezing) writes at once, and the rest refreshes on the 45s throttle.
const DEVICE_VOLATILE_HEALTH_FIELDS = new Set([
  "pending_sync_count",
  "oldest_pending_ms",
  "pending_sync_messages",
  "pending_sync_conversations",
  "sync_no_progress_ms",
  "loop_freeze_ms",
]);

/**
 * Does this beat say anything the stored device row does not already say?
 * Ignores the two timestamps the server derives from `now`: last_seen is the
 * value being throttled, and last_input_at is compared with a tolerance that
 * absorbs measurement drift but not real input. The volatile health fields
 * count only when they cross zero.
 */
export function deviceBeatChanged(
  existing: Record<string, any>,
  patch: Record<string, unknown>,
): boolean {
  return Object.entries(patch).some(([k, val]) => {
    if (k === "last_seen") return false;
    if (k === "last_input_at") {
      const prev = existing.last_input_at;
      return typeof prev !== "number" || Math.abs((val as number) - prev) >= INPUT_AT_TOLERANCE_MS;
    }
    if (DEVICE_VOLATILE_HEALTH_FIELDS.has(k)) {
      const prev = existing[k];
      if (typeof prev !== "number") return true;
      return (prev === 0) !== (val === 0);
    }
    return !sameHeartbeatValue(existing[k], val);
  });
}
