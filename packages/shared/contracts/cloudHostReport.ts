/**
 * What the app shows about a cloud host, from the two machines that know it.
 * Pure data; no runtime imports.
 *
 * - HostReadiness: the host's own view, from files on its disk (its mirror
 *   stamp, host tools report, host setup outcome, the logins it holds). Rides
 *   the host's heartbeat onto its device row (devices.host_readiness), only
 *   when it changed.
 * - CloudHostReport: the managing laptop's view, from its host registry and
 *   AWS (awake or asleep, instance, cost, saved images, logins it held back,
 *   the last action the web asked for). The laptop writes it onto the host's
 *   device row (devices.cloud_host).
 */

export interface HostReadiness {
  mirror?: { complete: boolean; files: number; applied_at?: string; host_edited: string[] };
  tools?: { ok: number; installed: number; missing: Array<{ tool: string; referenced_by?: string }>; at?: string };
  setup?: { ok: boolean; applied_at?: string; step?: string; error?: string; at?: string; packages?: string[]; services?: string[]; commands?: number };
  /** Login files present on the host that a laptop pushed (agent-auth-origin.json), as tool ids. */
  logins?: string[];
  cast_version?: string;
  run_ends_at?: number;
  at: number;
}

export const RUN_LIMIT_WARN_MINUTES = 30;
export const RUN_LIMIT_HOLD_MINUTES = 10;
export const runEndsAt = (startedAt: number, maxRunMinutes: number): number => startedAt + maxRunMinutes * 60_000;
export const runMinutesLeft = (endsAt: number, now: number): number => Math.max(0, Math.floor((endsAt - now) / 60_000));

export const CLOUD_HOST_ACTIONS = ["wake", "sleep", "setup", "image", "delete_image", "clone", "grow"] as const;

/**
 * Every size a Linux host can be recorded at, with its on-demand rate in
 * us-west-2. The CLI's price table includes these, so the confirm screen and
 * `cast hosts ls` quote the same number. The two smallest stay only so a
 * stored autoscale policy that names one still reads; nothing new gets them.
 */
export const CLOUD_HOST_SIZES = [
  { type: "t3.large", vcpu: 2, memory_gb: 8, hourly_usd: 0.0832 },
  { type: "t3.xlarge", vcpu: 4, memory_gb: 16, hourly_usd: 0.1664 },
  { type: "t3.2xlarge", vcpu: 8, memory_gb: 32, hourly_usd: 0.3328 },
  { type: "r7i.2xlarge", vcpu: 8, memory_gb: 64, hourly_usd: 0.5292 },
] as const;
export type CloudHostSize = (typeof CLOUD_HOST_SIZES)[number]["type"];

/**
 * The least memory a new cloud host gets (Ashot, 2026-12-16: a low-RAM cloud
 * machine is not useful). A codecast session typechecks cli (5.9 GB), web and
 * convex (3.4 GB each) beside its agents, so an 8 GB host could not judge a
 * change at all. Creating, cloning, autoscaling and resizing all hold to it.
 */
export const CLOUD_HOST_MIN_MEMORY_GB = 32;

/** The sizes offered for a new or resized host: the ones at or above the floor. */
export const CLOUD_HOST_OFFERED_SIZES = CLOUD_HOST_SIZES.filter((s) => s.memory_gb >= CLOUD_HOST_MIN_MEMORY_GB);

/** Memory of the instance types a host is likely to be, or null when unknown. */
export function cloudHostMemoryGb(type: string): number | null {
  const small: Record<string, number> = { "t3.micro": 1, "t3.small": 2, "t3.medium": 4 };
  return CLOUD_HOST_SIZES.find((s) => s.type === type)?.memory_gb ?? small[type] ?? null;
}

/** Why a new or resized host may not be this type, or null when it may. Custom types need an EC2 memory reading. */
export function cloudHostTooSmall(type: string, verifiedGb?: number): string | null {
  const gb = cloudHostMemoryGb(type) ?? verifiedGb;
  if (gb === undefined || !Number.isFinite(gb)) return `Cannot verify memory for ${type}. Cloud hosts need at least ${CLOUD_HOST_MIN_MEMORY_GB} GB.`;
  return gb < CLOUD_HOST_MIN_MEMORY_GB ? `${type} has ${gb} GB; cloud hosts get at least ${CLOUD_HOST_MIN_MEMORY_GB} GB (${CLOUD_HOST_OFFERED_SIZES.map((s) => s.type).join(", ")})` : null;
}

export const isCloudHostSize = (t: unknown): t is CloudHostSize => CLOUD_HOST_SIZES.some((s) => s.type === t);
/** A size a new host may be given: known, and at or above the floor. */
export const isOfferedCloudHostSize = (t: unknown): t is CloudHostSize => CLOUD_HOST_OFFERED_SIZES.some((s) => s.type === t);

/**
 * Autoscale, set on a Linux host (its template): when no awake host has room
 * for a new cloud session, the preparing laptop first wakes a sleeping host,
 * then launches another like the template, up to `max_extra` hosts it added.
 * Added hosts sleep on their own after the idle watchdog's minutes, so the
 * standing cost of an idle fleet is disk. Lives on the template's device row
 * (devices.cloud_autoscale); the laptop reads it at placement time.
 */
export interface CloudAutoscale {
  enabled: boolean;
  max_extra: number;
  size: CloudHostSize;
  at: number;
}
export const CLOUD_AUTOSCALE_MAX_EXTRA_CHOICES = [1, 2, 3] as const;
export const CLOUD_AUTOSCALE_DEFAULT_SIZE: CloudHostSize = "t3.2xlarge";
export type CloudHostAction = (typeof CLOUD_HOST_ACTIONS)[number];

export interface CloudHostReport {
  /** The laptop that manages the host (its registry holds the key) and runs the web's actions. */
  managed_by: string;
  instance_id: string;
  /** The instance's own name (its AWS Name tag): what tells hosts apart in a picker. */
  name?: string;
  provider: "aws" | "scaleway-mac" | "codecast" | "namespace";
  region?: string;
  instance_type?: string;
  state: "running" | "stopped" | "pending" | "stopping" | "missing" | "unknown";
  hourly_usd?: number;
  disk_monthly_usd?: number;
  disk_gib?: number;
  idle_stop_minutes?: number;
  max_run_minutes?: number;
  images: Array<{ id: string; name: string; created: string }>;
  /** Logins the laptop has but did not push, with why (a lapsed token, laptop paths). */
  logins_held: Array<{ id: string; reason: string }>;
  /** While a wake runs, `detail` holds its current WakePhase; once it ends, the child's last lines. */
  last_action?: { action: CloudHostAction; status: "running" | "ok" | "failed"; detail?: string; at: number };
  /** Launched by autoscale (it counts against a template's max_extra). */
  autoscaled?: boolean;
  at: number;
}

/**
 * Where a host's boot is, as the wake command passes it along: `cast cloud
 * wake` prints one `::wake-phase <key>` line per phase, the laptop's daemon
 * puts the key in the running wake's `last_action.detail`, and the web shows
 * its label under the step it belongs to. A key, never free text, so the web
 * can place it and a phase's wording lives here alone.
 */
export const WAKE_PHASES = {
  booting: { label: "booting the instance", step: "starting" },
  running: { label: "instance running", step: "starting" },
  ssh_wait: { label: "waiting for SSH", step: "starting" },
  ssh_up: { label: "SSH connected", step: "connecting" },
  daemon: { label: "finding the daemon", step: "connecting" },
  home: { label: "copying logins and tools", step: "connecting" },
} as const satisfies Record<string, { label: string; step: "starting" | "connecting" }>;
export type WakePhase = keyof typeof WAKE_PHASES;

const WAKE_PHASE_PREFIX = "::wake-phase ";
export const wakePhaseLine = (phase: WakePhase): string => `${WAKE_PHASE_PREFIX}${phase}`;
/** The phase a wake child's output line announces, or null for any other line. */
export function parseWakePhaseLine(line: string): WakePhase | null {
  const t = line.trim();
  if (!t.startsWith(WAKE_PHASE_PREFIX)) return null;
  const key = t.slice(WAKE_PHASE_PREFIX.length);
  return isWakePhase(key) ? key : null;
}
export const isWakePhase = (v: unknown): v is WakePhase => typeof v === "string" && Object.prototype.hasOwnProperty.call(WAKE_PHASES, v);

/** The login file on the host → the tool it belongs to (for HostReadiness.logins). */
export function loginIdForHostPath(p: string): string {
  const rules: Array<[RegExp, string]> = [
    [/\.codex\/auth\.json$/, "codex"], [/\.grok\/auth\.json$/, "grok"], [/\.gemini\/oauth_creds\.json$/, "gemini"], [/\.gemini\/antigravity-/, "antigravity"],
    [/opencode\/auth\.json$/, "opencode"], [/\.pi\/agent\/auth\.json$/, "pi"], [/gh\/hosts\.yml$/, "gh"],
    [/cloudflare\/config/, "cloudflare"], [/\.wrangler\//, "wrangler"], [/\.convex\//, "convex"], [/\.aws\//, "aws"],
    [/\.railway\//, "railway"], [/\.fly\//, "fly"], [/com\.vercel\.cli/, "vercel"], [/netlify/, "netlify"],
    [/\.supabase\//, "supabase"], [/stripe/, "stripe"], [/\.expo\//, "expo"], [/\.kube\//, "kube"], [/\.npmrc$/, "npm"],
    [/\.netrc$/, "netrc"], [/\.pgpass$/, "pgpass"], [/\.git-credentials$/, "git-credentials"], [/gcloud\//, "gcloud"],
  ];
  return rules.find(([re]) => re.test(p))?.[1] ?? p.replace(/^~\//, "");
}

/** The host's whole-screen VNC client (noVNC through websockify), on the host's loopback. */
export const HOST_NOVNC_PORT = 6080;

/** noVNC's page at a local port that reaches HOST_NOVNC_PORT: connects at once, scaled to fit. */
export function hostScreenUrl(localPort: number): string {
  return `http://127.0.0.1:${localPort}/vnc.html?autoconnect=1&resize=scale&path=`;
}
