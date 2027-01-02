// A machine as the devices feed sends it, with no UI attached, so logic that
// only needs its shape (managed policy, the phone) can import it without the
// device badge's components.
export type Device = {
  device_id: string;
  routing_pool?: import("@codecast/shared/contracts").RoutingPool;
  label: string;
  /** A name set in Settings. Absent means the automatic name from the hostname. */
  display_name?: string | null;
  /** A team-icon token, and its color. Absent means the platform glyph. */
  icon?: string | null;
  icon_color?: string | null;
  platform: string;
  /** Heartbeat-reported machine name. Only ever a placeholder for ssh_host. */
  hostname?: string;
  /** User-set SSH target (Settings → Devices); absent = no way to reach it. */
  ssh_host?: string;
  last_seen: number;
  is_remote: boolean;
  /** A cloud host running line work (convex ccSwitchAhead.hostsLineWork). */
  line_host?: boolean;
  /** Shared machines carry their classification without their reservation notes. */
  infrastructure?: boolean;
  local_project_roots: string[];
  /** Teams this machine is open to (Settings > Machines); teammates there may
   *  start sessions on it. Empty or absent = private. */
  shared_team_ids?: string[];
  /** The team that manages it through an MDM, or whose admins removed it (devices.listDevices). */
  managed?: { team_id: string; team_name: string; state: "managed" | "removed"; at: number };
  /** Installed agent-feature snippets (by slug) + stable mode, heartbeat-reported. */
  settings?: {
    snippets?: Record<string, boolean>;
    stable_mode?: "solo" | "team" | "off";
    stable_global?: boolean;
    /** Codecast's Claude Code hooks installed here; absent from daemons that
     *  predate the switch (their hooks are always installed). */
    hooks_enabled?: boolean;
    /** May this machine update codecast without being asked each time? */
    auto_update?: boolean;
    /** Does the session trailer hook add Codecast-Session to commits here?
     *  Absent from daemons that predate the setting. */
    session_trailer?: boolean;
    wip_snapshots_enabled?: boolean;
    /** Change runs this machine checks at once; 0 = it takes none. Absent from daemons that predate it. */
    change_checks_per_machine?: number;
  };
  /** The cast version the daemon runs, a newer release it could take, and
   *  whether it is below the fleet minimum (Settings > Daemon). */
  cli_version?: string;
  update_available?: string;
  update_required?: boolean;
  /** Self update (convex lib/deviceUpdate.ts): can this install replace its
   *  own binary, how it was installed, and the Update button's request. */
  can_self_update?: boolean;
  distribution?: "installer" | "brew" | "npm" | "source";
  update_requested_at?: number;
  update_state?: "requested" | "installing" | "failed";
  update_error?: string;
  /** An MCP server sign-in running on this machine (convex/mcpLogin.ts). */
  mcp_login_flow?: {
    status: "pending" | "confirmed" | "rejected";
    client: "claude" | "codex";
    server: string;
    url?: string;
    notice?: string;
    notice_at?: number;
    reason?: string;
    started_at: number;
    finished_at?: number;
  };
  /** When this daemon process started (devices.listDevices). */
  daemon_started_at?: number;
  /** Per-repo git health on this device (daemon gitPlane sweep). */
  git_plane?: Array<{
    root: string;
    origin?: string;
    origin_ok: boolean;
    fetch_ok?: boolean;
    ahead?: number;
    behind?: number;
    branch?: string;
    fetched_at?: number;
    repaired_from?: string;
    needs_access?: boolean;
    identity?: string;
    error?: string;
  }>;
  /** The device's PUBLIC git key — pasteable into GitHub to grant repo access. */
  git_pubkey?: string;
  /** What this machine's gh says of the pull requests it watches without the App (devices.listDevices, owner-only): signed out, or no access to these repositories. */
  gh_watch?: import("@codecast/shared/contracts/watchedPr").GhWatch;
  /** The loop freeze budget for this machine: blocked ms in the last hour, the
   * worst single freeze, and the stacks it was in (devices.listDevices). */
  loop_freeze_1h_ms?: number;
  loop_freeze_max_ms?: number;
  loop_freeze_top?: string;
  /** A cloud host's own readiness (its heartbeat) and its managing laptop's report (Settings > Machines). */
  host_readiness?: import("@codecast/shared/contracts").HostReadiness;
  cloud_host?: import("@codecast/shared/contracts").CloudHostReport;
  /** The logins this computer sends to the person's machines: what is about to leave them, what one refused, and the presses its daemon has not carried out yet. */
  login_report?: import("@codecast/shared/contracts").LoginReport;
  login_answers?: import("@codecast/shared/contracts").LoginAnswer[];
  /** Work waiting for this host since then (its next beat clears it), and the server's own start of it when it owns one (lib/hostWake). */
  wake_requested_at?: number;
  cloud_wake?: { request_at: number; status: "pending" | "starting" | "awake" | "failed"; attempt: number; last_error?: string };
  /** Autoscale with this host as the template (devices.cloud_autoscale). */
  cloud_autoscale?: import("@codecast/shared/contracts").CloudAutoscale;
  /** What keeps this machine from reading a cloud agent provider (its heartbeat): it is not connected to that one. */
  cloud_agent_blocks?: import("@codecast/shared/contracts").CloudAgentSetupBlock[];
  /** An OpenCode store on this machine has neither generation's tables: its sessions cannot be read until codecast is updated. */
  opencode_store_unreadable?: boolean;
  tailnet?: import("@codecast/shared/contracts/peerTransport").PeerTailnet;
  direct_links_off?: boolean;
  /** The agent CLIs this machine has (AgentClientId). Unset: not known. */
  agent_clis?: string[];
  /** Claude provider profiles this machine reports (ids and models only), and the name, icon and color a person gave each. */
  claude_profiles?: import("@codecast/shared/contracts/modelOptions").DeviceClaudeProfileInventory;
  claude_profile_looks?: import("@codecast/shared/contracts/claudeProfileLook").ClaudeProfileLooks;
  /** Codex and OpenCode profiles this machine reports, and the looks a person gave them by agent then profile id. */
  codex_profiles?: import("@codecast/shared/contracts/codexProfile").DeviceCodexProfileInventory;
  opencode_profiles?: import("@codecast/shared/contracts/opencodeProfile").DeviceOpencodeProfileInventory;
  agent_profile_looks?: import("@codecast/shared/contracts/agentProfile").AgentProfileLooks;
  /** The one job this machine is kept for; automatic placement skips it (devices.reserved_for). */
  reserved_for?: string;
  /** Outcomes with this machine as the source. */
  peer_links?: Array<import("@codecast/shared/contracts/peerTransport").PeerLinkOutcome & { to_device_id: string; last_relay_ok_at?: number }>;
  online: boolean;
};

/** A request the daemon has not picked up in this long no longer holds the
 *  button: an older daemon reports no run, and pressing again is the retry. */
const UPDATE_HOLD_MS = 10 * 60 * 1000;

/** Whether an update is under way on the machine, so Update waits. */
export function deviceUpdateHeld(d: Pick<Device, "update_state" | "update_requested_at">, now: number): boolean {
  return d.update_state === "installing" || (d.update_state === "requested" && now - (d.update_requested_at ?? 0) < UPDATE_HOLD_MS);
}
