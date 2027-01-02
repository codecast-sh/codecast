// Alex's machines as the device-scoped screens read them (Agent features,
// Settings > Devices, Provider Keys, Claude Accounts): the laptop and the
// acme-linux cloud machine from ./extras, with the feature switches their
// heartbeats report, plus an acme-mac cloud Mac that sleeps until a session
// moves to it. A command a screen sends a machine (a setup check, a sign-in
// probe) is answered the way the machine would answer it, through the
// watched-command outcome. Mobile's Metro reaches this file, so imports stay
// relative.

import type { AcmePart } from "./parts";
import { MACHINES } from "./extras";
import { HOUR, MIN, cid } from "./world";

export const LAPTOP_ID = "acme-mbp-alex";
export const LINUX_ID = "acme-linux";
export const MAC_ID = "acme-mac";

/** The features switched on on Alex's laptop: the hands-on-the-machine set and the everyday ones. */
const LAPTOP_SNIPPETS = Object.fromEntries(
  ["browser", "computer", "check", "vault", "limits", "skills", "memory", "messaging", "tasks", "state", "pr", "decide", "publish", "visual", "triggers", "workflows", "orchestration"].map((s) => [s, true]),
);

/** `?acme-logins=leaving` in the address: Codex is signed out on the laptop and about to leave the cloud machines, and one login on acme-linux comes from another Mac. */
const loginReport = (now: number) =>
  typeof location !== "undefined" && new URLSearchParams(location.search).get("acme-logins") === "leaving"
    ? {
        leaving: [{ login: "codex", since: now - 5 * HOUR, at: now + 19 * HOUR, machines: [LINUX_ID, MAC_ID] }],
        refused: [{ login: "gh", machine: LINUX_ID, on_record: STUDIO_ID, at: now - 5 * HOUR }],
      }
    : undefined;
const STUDIO_ID = "acme-studio";

/**
 * `?acme-gh=<state>` in the address: Alex's dashboard session shepherds a pull request of a private repository that acme's
 * GitHub App does not serve, from the laptop's own gh (S7 of docs/architecture/pull-requests.md). `well` (looking),
 * `signed_out`, `no_access`, `rate_limited`, `not_found` or `off` (the laptop has not looked for 45 minutes). With none,
 * the session shepherds nothing of the kind.
 */
// Read once, at the first look: the address loses the flag when the page moves to a session, and the world is stamped again every 15 seconds.
let held: string | null | undefined;
export const GH_STATE = (): string | null => {
  if (held === undefined) held = typeof location !== "undefined" ? new URLSearchParams(location.search).get("acme-gh") : null;
  return held;
};

/** The card line of that pull request, as the server writes it on the session (lib/prCardStatus). */
export const watchedPrStatus = (now: number) => {
  const state = GH_STATE();
  if (!state) return undefined;
  const problem = ["signed_out", "no_access", "rate_limited", "not_found"].includes(state) ? state : undefined;
  return {
    pr_id: cid("watchedinfra12"),
    repository: "acme/infra-private",
    number: 12,
    title: "Rotate the billing signing keys",
    state: "review_pending",
    at: now,
    watch: { looked_at: state === "off" ? now - 45 * MIN : now - 2 * MIN, ...(problem ? { problem, problem_at: now - MIN } : {}), ...(problem === "signed_out" || problem === "no_access" ? { device_id: LAPTOP_ID } : {}) },
  };
};

/** What the laptop's gh says of itself while the flag holds a problem it can mend. */
const ghWatch = (now: number) => {
  const state = GH_STATE();
  return state === "signed_out" ? { problem: "signed_out", at: now - MIN } : state === "no_access" ? { problem: "no_access", repos: ["acme/infra-private"], at: now - MIN } : undefined;
};

export const MACHINE_ROSTER = (now: number) => {
  const [laptop, linux] = MACHINES(now) as any[];
  const report = loginReport(now);
  return [
    ...(report ? [{ device_id: STUDIO_ID, label: "acme-studio", display_name: "Alex's Mac Studio", platform: "darwin", last_seen: now, is_remote: false, online: true, local_project_roots: [], cli_version: "1.1.240" }] : []),
    { ...laptop, ...(report ? { login_report: report } : {}), ...(ghWatch(now) ? { gh_watch: ghWatch(now) } : {}), cli_version: "1.1.240", provider_key_pubkey: "acme-fixture-pubkey-not-a-real-key", managed_provider_ids: [], settings: { snippets: LAPTOP_SNIPPETS, stable_mode: "team", stable_global: false, hooks_enabled: true, auto_update: true } },
    {
      ...linux,
      cli_version: "1.1.240",
      cloud_host: { ...linux.cloud_host, instance_type: "t3.xlarge", hourly_usd: 0.1664, disk_monthly_usd: 6.4, disk_gib: 80, idle_stop_minutes: 30, images: [], logins_held: [], at: now - MIN },
      settings: { snippets: { ...LAPTOP_SNIPPETS, computer: false }, stable_mode: "team", hooks_enabled: true, auto_update: true } },
    {
      device_id: MAC_ID,
      label: "acme-mac",
      platform: "darwin",
      last_seen: now - 6 * HOUR,
      is_remote: true,
      online: false,
      local_project_roots: ["~/src"],
      cli_version: "1.1.240",
      settings: { snippets: LAPTOP_SNIPPETS, stable_mode: "team", hooks_enabled: true },
    },
  ];
};

/* ── Commands a screen sends a machine, and the machine's answers ─────────── */

/** How each tool's setup stands on the laptop. `?acme-setup=pending` in the
 *  address shows the macOS grants not yet given (the Computer card's steps). */
function setupStatus(tool: string, forSession: boolean) {
  // A session's own card (a blocked step) always finds the step not done yet.
  const pending = forSession || (typeof location !== "undefined" && new URLSearchParams(location.search).get("acme-setup") === "pending");
  // `installed` stays unreported while pending: a known-missing extension hides the Pair step.
  if (tool === "browser") return { tool, ready: !pending, ...(pending ? {} : { installed: true }), paired: !pending, connected: !pending, chrome_running: true };
  return { tool, ready: !pending, accessibility: !pending, screen_recording: !pending, supported: true };
}

/** The laptop's Codex sign-in, as Connect Codex checks it. `?acme-codex=expired`,
 *  `api-key` or `none` in the address shows the dialog's other states. */
function codexLogin() {
  const state = typeof location !== "undefined" && new URLSearchParams(location.search).get("acme-codex");
  if (state === "expired") return { login: "expired", account: "alex@acme.dev" };
  if (state === "api-key") return { login: "signed_out", detail: "Codex there uses an API key, and Codex Cloud needs a ChatGPT sign-in. Signing in moves that Codex from the API key to your ChatGPT plan." };
  if (state === "none") return { login: "signed_out" };
  return { login: "signed_in", account: "alex@acme.dev", plan: "ChatGPT Plus" };
}

const outcomes = new Map<string, unknown>();
let commandSeq = 0;
/** A command id for this outcome; Convex-shaped, unique per send so each watch reads fresh. */
function sent(outcome: unknown) {
  const id = cid(`cmd${++commandSeq}x${Date.now().toString(36)}`);
  outcomes.set(id, outcome);
  return id;
}

export const MACHINE_ANSWERS: Record<string, (args: any) => unknown> = {
  "devices:listDevices": () => MACHINE_ROSTER(Date.now()),
  "devices:enqueueAgentToolSetupCommand": (args) => ({ command_id: sent({ state: "done", setup: setupStatus(String(args?.tool), !!args?.conversation_id) }) }),
  "devices:enqueueCloudAgentLoginCommand": () => ({ command_id: sent({ state: "done", ...codexLogin() }) }),
  "devices:watchedCommandOutcome": (args) => outcomes.get(String(args?.command_id)) ?? { state: "pending" },
};

export const MACHINES_PART: AcmePart = {
  name: "machines",
  answers: MACHINE_ANSWERS,
  // The roster in the store from the first frame, for an app whose feeder does not
  // run in its fixture mode (the phone's store shots); the web feeder answers the same rows.
  seed: (s, now) => s.setMachineRoster(MACHINE_ROSTER(now)),
};
