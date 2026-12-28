/**
 * The agent auth bundle: every agent login this laptop holds, gated per
 * harness, carried to a host in ONE ssh round trip (remote/session-move.ts
 * copyAgentAuthToRemote*) and applied there by the python receiver
 * (remote/agentAuthReceiver.py.ts).
 *
 * Pure planners live here so they can be unit-tested without ssh: what to
 * ship (`collectAgentAuthBundle`), whether a blob is worth shipping (the
 * `*AuthHealth` gates), the content hash the daemon dedupes on
 * (`bundleHash`), which hosts a tick should push to (`planAgentAuthPush`),
 * and the allow-listed slice of ~/.claude/settings.json env
 * (`readClaudeSettingsEnvForMirror`).
 *
 * One-way by design, like the Claude credential push: the laptop is
 * canonical for what it ships, and a login made on the host is never
 * overwritten by a file the gate refuses. Each gate mirrors what the harness
 * does with the grant — codex rotates its refresh token on refresh (so only a
 * live access-token JWT ships), Google does not rotate gemini's refresh token
 * (so `refresh_token` present is the whole test; antigravity's is the same
 * grant, and travels only to hosts it is turned on for), grok ships only API-key
 * entries (its grok.com sign-in rotates, so each host signs in itself),
 * opencode/pi carry per-provider entries with their own `expires`.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileAsync, spawnSync, whichBin } from "../proc.js";
import { PROVIDER_KEYS, type AgentClientId } from "@codecast/shared/contracts";
import { MIRROR_EXCLUDED_ENV_VARS } from "../agentEnv.js";
import { agentSpawnPath } from "../agentSpawnPath.js";
import { codexAccessExpired, decodeCodexAuth } from "../codexAuthDecode.js";
import { remapHome } from "../cloud/mirror/transform.js";
import { awsProfileFiles, awsProfileNames, describeAwsProfiles, type AwsProfileSetting } from "./awsProfiles.js";
import type { RemoteHost } from "./session-move.js";

// ---------------------------------------------------------------------------
// Bundle shape (the ssh stdin payload; never Convex)
// ---------------------------------------------------------------------------

export interface AgentAuthFile {
  /** `~/`-relative path on the host. */
  path: string;
  content: string;
  mode: number;
  /** codex only: epoch ms of the blob's `last_refresh`, for the host-fresher rule. */
  last_refresh?: number;
  /** A digest of the part of the login that lasts, when the rest is refreshed hourly: bundleHash reads it instead of `content`. */
  grant?: string;
  /** `content` is base64 of the bytes (a login store that is a database, gcloud's). */
  encoding?: "base64";
}

export interface AgentAuthBundle {
  origin: { user_id: string; device_id: string; pushed_at: string };
  files: AgentAuthFile[];
  /** `~/`-relative paths the laptop no longer has — deleted on the host. */
  absent: string[];
  /** Present = merge these keys into the host's ~/.claude/settings.json env (and drop the ones it mirrored before). */
  claudeEnv?: Record<string, string>;
  /** Repo checkouts / move dirs to append `[projects."<path>"] trust_level = "trusted"` for in the host's ~/.codex/config.toml. */
  codexTrustPaths: string[];
  /** The host's AWS profile setting, present once a person made or undid one: the receiver keeps the newest (agentAuthReceiver.py.ts). */
  awsPin?: AwsProfileSetting;
}

export interface AuthGate {
  /** The bytes to ship, or null when the blob must not leave the laptop. */
  ship: string | null;
  reason?: string;
  /** codex: epoch ms of `last_refresh`. */
  lastRefresh?: number;
  /** AgentAuthFile.grant. */
  grant?: string;
}

// ---------------------------------------------------------------------------
// Per-harness gates
// ---------------------------------------------------------------------------

function parseJson(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * codex ~/.codex/auth.json: ship iff the access token is a JWT whose `exp`
 * is in the future (codex's refresh rotates the refresh token, so an expired
 * blob pushed to the host would make the host refresh and orphan the
 * laptop's copy). An API-key login (no usable tokens, `OPENAI_API_KEY` a
 * non-empty string) has no rotating grant and ships as is. Note the
 * ChatGPT-mode blob carries `OPENAI_API_KEY: null` BESIDE its tokens, so the
 * JWT decides whenever tokens are present.
 */
export function codexAuthHealth(raw: string | null, now = Date.now()): AuthGate {
  if (raw === null) return { ship: null, reason: "no codex login" };
  const parsed = parseJson(raw);
  if (!isObject(parsed)) return { ship: null, reason: "malformed" };
  const summary = decodeCodexAuth(raw);
  const lastRefresh = summary.last_refresh;
  const tokens = isObject(parsed.tokens) ? parsed.tokens : undefined;
  if (summary.usable && tokens) {
    if (summary.access_expires_at === undefined) return { ship: null, reason: "malformed", ...(lastRefresh !== undefined ? { lastRefresh } : {}) };
    if (codexAccessExpired(summary, now)) return { ship: null, reason: "access token expired", ...(lastRefresh !== undefined ? { lastRefresh } : {}) };
    return { ship: raw, ...(lastRefresh !== undefined ? { lastRefresh } : {}) };
  }
  if (summary.api_key) return { ship: raw, ...(lastRefresh !== undefined ? { lastRefresh } : {}) };
  return { ship: null, reason: "logged-out stub" };
}

/**
 * gemini ~/.gemini/oauth_creds.json: ship iff it carries a refresh_token.
 * `expiry_date` is the one-hour Google access token, refreshed with a refresh
 * token Google does not rotate — an expiry gate would almost never ship.
 */
export function geminiAuthHealth(raw: string | null): AuthGate {
  if (raw === null) return { ship: null, reason: "no gemini login" };
  const parsed = parseJson(raw);
  if (!isObject(parsed)) return { ship: null, reason: "malformed" };
  if (typeof parsed.refresh_token === "string" && parsed.refresh_token) return { ship: raw };
  return { ship: null, reason: "no refresh token" };
}

/**
 * antigravity's login file (agy 1.6.4): `{ token: { access_token,
 * refresh_token, expiry }, auth_method, unified }`. agy rewrites it each time
 * it refreshes the hourly access token and keeps the refresh token, so the
 * refresh token alone says whether the login changed.
 */
export function antigravityAuthHealth(raw: string | null): AuthGate {
  if (raw === null) return { ship: null, reason: "no antigravity login" };
  const parsed = parseJson(raw);
  if (!isObject(parsed) || !isObject(parsed.token)) return { ship: null, reason: "malformed" };
  const refresh = parsed.token.refresh_token;
  if (typeof refresh !== "string" || !refresh) return { ship: null, reason: "no refresh token" };
  return { ship: raw, grant: createHash("sha256").update(refresh).digest("hex") };
}

/** `expires`/`expires_at` in seconds or milliseconds → epoch ms, or undefined when absent/unparseable. */
function expiryMs(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * grok ~/.grok/auth.json: `{ "<scope url>": { "key": "<token>", … }, … }`.
 * An API-key entry is a static key and ships. A grok.com sign-in (grok ≥1.0.5x)
 * is OAuth: its entry carries a `refresh_token` that xAI rotates on every
 * refresh, so a copy on a host revokes the laptop's grant the first time either
 * side refreshes (jx71x5f, 2026-11-18: hosts refreshed at 05:25Z and 11:20Z,
 * the laptop's next refresh got invalid_grant and grok emptied its store). A
 * file holding any such entry stays on this machine whole: shipping the rest
 * would overwrite the host's own sign-in. Each host signs in with `grok login`.
 * An entry that carries a numeric `expires`/`expires_at` (seconds or ms) is honored.
 */
export function grokAuthHealth(raw: string | null, now = Date.now()): AuthGate {
  if (raw === null) return { ship: null, reason: "no grok login" };
  const parsed = parseJson(raw);
  if (!isObject(parsed)) return { ship: null, reason: "malformed" };
  if (Object.values(parsed).some((entry) => isObject(entry) && typeof entry.refresh_token === "string" && entry.refresh_token)) {
    return { ship: null, reason: "grok.com sign-in rotates its refresh token; each host signs in itself" };
  }
  let expired = false;
  for (const entry of Object.values(parsed)) {
    if (!isObject(entry) || typeof entry.key !== "string" || !entry.key) continue;
    const exp = expiryMs(entry.expires_at ?? entry.expires);
    if (exp !== undefined && exp <= now) { expired = true; continue; }
    return { ship: raw };
  }
  return { ship: null, reason: expired ? "every key expired" : "no key" };
}

/**
 * opencode / pi auth.json: a provider-keyed map. Drop `type:"oauth"` entries
 * whose `expires` is past (their refresh may rotate), keep api/api_key/
 * wellknown entries; null when nothing remains. Returns the filtered blob.
 */
export function filterProviderAuthMap(raw: string | null, now = Date.now()): AuthGate {
  if (raw === null) return { ship: null, reason: "no login" };
  const parsed = parseJson(raw);
  if (!isObject(parsed)) return { ship: null, reason: "malformed" };
  const kept: Record<string, unknown> = {};
  let dropped = 0;
  for (const [provider, entry] of Object.entries(parsed)) {
    if (!isObject(entry)) continue;
    if (entry.type === "oauth") {
      const exp = expiryMs(entry.expires);
      if (exp !== undefined && exp <= now) { dropped++; continue; }
    }
    kept[provider] = entry;
  }
  if (!Object.keys(kept).length) return { ship: null, reason: dropped ? "every entry expired" : "no entries" };
  return { ship: JSON.stringify(kept, null, 2) + "\n" };
}

// ---------------------------------------------------------------------------
// Sources
// ---------------------------------------------------------------------------

export interface AgentAuthSource {
  id: string;
  /** The agent this login belongs to; absent for a tool login (gh, a cloud or deploy CLI). */
  client?: AgentClientId;
  /** Where the file lives on THIS machine (honours the harness's own env overrides). */
  localPath: (home: string, env: NodeJS.ProcessEnv) => string;
  /** Where it lives on the host, `~/`-relative (the harness's default there). */
  remotePath: string;
  gate: (raw: string | null, now: number) => AuthGate;
  /** Ships only alongside this source (google_accounts.json beside live gemini creds). */
  requires?: string;
  /** The login's text when it is not simply the file's (gh keeps its token in the keychain). */
  read?: (home: string, env: NodeJS.ProcessEnv) => string | null;
  /** The name a host's login setting calls it by, when several files make one login (aws's two). Default: `id`. */
  login?: string;
  /** Travels only to a host it was turned on for (HostLogins.also), and never to one open to other people (cloudHost toRemoteHost). */
  optIn?: boolean;
  /** The file names laptop paths (a CLI that links directories): rewrite the home to the host's. */
  remapHome?: boolean;
}

const xdgData = (home: string, env: NodeJS.ProcessEnv) => env.XDG_DATA_HOME || path.join(home, ".local", "share");

const ANTIGRAVITY_LOGIN_FILE = "antigravity-oauth-token-unified";
const antigravityLogin = (h: string) => path.join(h, ".gemini", "antigravity-cli", ANTIGRAVITY_LOGIN_FILE);

export const AGENT_AUTH_SOURCES: readonly AgentAuthSource[] = [
  { id: "codex", client: "codex", localPath: (h, e) => path.join(e.CODEX_HOME || path.join(h, ".codex"), "auth.json"), remotePath: "~/.codex/auth.json", gate: codexAuthHealth },
  { id: "grok", client: "grok", localPath: (h, e) => path.join(e.GROK_HOME || path.join(h, ".grok"), "auth.json"), remotePath: "~/.grok/auth.json", gate: grokAuthHealth },
  { id: "gemini", client: "gemini", localPath: (h) => path.join(h, ".gemini", "oauth_creds.json"), remotePath: "~/.gemini/oauth_creds.json", gate: (raw) => geminiAuthHealth(raw) },
  { id: "gemini-accounts", client: "gemini", localPath: (h) => path.join(h, ".gemini", "google_accounts.json"), remotePath: "~/.gemini/google_accounts.json", gate: (raw) => (raw === null ? { ship: null, reason: "absent" } : { ship: raw }), requires: "gemini", login: "gemini" },
  // Opt in: Google does not say whether one person may copy this login between their machines, and has warned that passing it through another app can get the account suspended from Antigravity.
  { id: "antigravity", client: "antigravity", localPath: antigravityLogin, remotePath: `~/.gemini/antigravity-cli/${ANTIGRAVITY_LOGIN_FILE}`, gate: antigravityAuthHealth, optIn: true },
  // Two empty files, one for the keychain agy tries first and one for the login file it falls back to. With either missing, agy says it is not signed in, token or no token (1.6.4).
  ...["~/.gemini/antigravity-unified-session", `~/.gemini/antigravity-cli/${ANTIGRAVITY_LOGIN_FILE}-session`].map((remotePath, i): AgentAuthSource => (
    { id: `antigravity-session-${i + 1}`, client: "antigravity", localPath: antigravityLogin, read: () => "", remotePath, gate: () => ({ ship: "" }), requires: "antigravity", login: "antigravity", optIn: true })),
  { id: "opencode", client: "opencode", localPath: (h, e) => path.join(xdgData(h, e), "opencode", "auth.json"), remotePath: "~/.local/share/opencode/auth.json", gate: filterProviderAuthMap },
  { id: "pi", client: "pi", localPath: (h) => path.join(h, ".pi", "agent", "auth.json"), remotePath: "~/.pi/agent/auth.json", gate: filterProviderAuthMap },
];

// ---------------------------------------------------------------------------
// Tool logins: the other CLIs a session drives (GitHub, cloud and deploy CLIs)
// ---------------------------------------------------------------------------

/** A login file that is its own gate: present and non-empty ships as is. */
export function presentLogin(raw: string | null): AuthGate {
  if (raw === null) return { ship: null, reason: "no login" };
  return raw.trim() ? { ship: raw } : { ship: null, reason: "empty" };
}

/**
 * An OAuth login whose refresh may rotate: ship only while its access token
 * is live, the codex rule, so the host never refreshes the laptop's grant
 * away. `expiresField` names the expiry (an ISO date or epoch seconds/ms).
 */
export function liveOAuthLogin(expiresField: string, format: "json" | "toml" = "json") {
  return (raw: string | null, now: number): AuthGate => {
    if (raw === null) return { ship: null, reason: "no login" };
    let expiry: unknown;
    if (format === "json") {
      const parsed = parseJson(raw);
      if (!isObject(parsed)) return { ship: null, reason: "malformed" };
      expiry = parsed[expiresField];
    } else {
      expiry = new RegExp(`^\\s*${expiresField}\\s*=\\s*"?([^"\\n]+)"?`, "m").exec(raw)?.[1];
    }
    const ms = typeof expiry === "string" && !/^\d+(\.\d+)?$/.test(expiry) ? Date.parse(expiry) : expiryMs(expiry);
    if (ms === undefined || Number.isNaN(ms)) return { ship: raw };
    return ms > now ? { ship: raw } : { ship: null, reason: "access token expired" };
  };
}

/** Where a CLI keeps its config on this OS: macOS's Library folder, else its dotfile path. */
function platformPath(darwin: string, other: string) {
  return (home: string) => path.join(home, process.platform === "darwin" ? darwin : other);
}

// The daemon reads the gh login every minute to notice a change, and
// `gh auth token` held the event loop for 1 to 15 seconds each time on a
// loaded machine (2026-10-09). A login change rewrites hosts.yml, so the token
// is reused while that file is unchanged, and asked again after
// GH_TOKEN_TTL_MS to catch a re-login that left the file as it was. A failed
// or timed out ask is remembered for GH_TOKEN_RETRY_MS: forgetting it made
// every tick ask again and freeze the daemon for the full timeout once a
// minute (2026-10-17). The daemon fills the cache with primeGhToken, off the
// loop, so its own reads never spawn.
const GH_TOKEN_TTL_MS = 30 * 60_000;
const GH_TOKEN_RETRY_MS = 10 * 60_000;
const GH_TOKEN_ARGS = ["auth", "token", "--hostname", "github.com"];
let ghTokenCache: { dir: string; hosts: string; token: string; at: number } | null = null;

const ghTokenOptions = (env: NodeJS.ProcessEnv) => ({ encoding: "utf-8" as const, timeout: 10_000, env: { ...env, PATH: agentSpawnPath() } });

const ghConfigDir = (home: string, env: NodeJS.ProcessEnv) => env.GH_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "gh");

/** hosts.yml and its folder, or null when gh is not logged in here. */
function ghHosts(home: string, env: NodeJS.ProcessEnv): { dir: string; hosts: string } | null {
  const dir = ghConfigDir(home, env);
  try { return { dir, hosts: fs.readFileSync(path.join(dir, "hosts.yml"), "utf-8") }; } catch { return null; }
}

const ghTokenInline = (hosts: string) => /^\s+oauth_token:\s*\S/m.test(hosts);

/** The remembered answer ("" for a failed ask) while it is still good, else undefined. */
function cachedGhToken(dir: string, hosts: string, now: number): string | undefined {
  const c = ghTokenCache;
  if (!c || c.dir !== dir || c.hosts !== hosts) return undefined;
  return now - c.at < (c.token ? GH_TOKEN_TTL_MS : GH_TOKEN_RETRY_MS) ? c.token : undefined;
}

function rememberGhToken(dir: string, hosts: string, stdout: string | undefined, now: number): string {
  const token = (stdout ?? "").trim();
  ghTokenCache = { dir, hosts, token, at: now };
  return token;
}

function ghKeychainToken(dir: string, hosts: string, env: NodeJS.ProcessEnv, now: number): string {
  const cached = cachedGhToken(dir, hosts, now);
  if (cached !== undefined) return cached;
  const r = spawnSync("gh", GH_TOKEN_ARGS, ghTokenOptions(env));
  return rememberGhToken(dir, hosts, r.status === 0 ? r.stdout : "", now);
}

/** Ask gh for the keychain token without holding the event loop, so the next readGhLogin answers from the cache. */
export async function primeGhToken(home: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<void> {
  const found = ghHosts(home, env);
  if (!found || ghTokenInline(found.hosts) || cachedGhToken(found.dir, found.hosts, now) !== undefined) return;
  let stdout = "";
  try { stdout = (await execFileAsync("gh", GH_TOKEN_ARGS, ghTokenOptions(env))).stdout; } catch {}
  rememberGhToken(found.dir, found.hosts, stdout, now);
}

/**
 * gh's hosts.yml as the host must hold it. On a Mac gh keeps the token in the
 * keychain and hosts.yml only names the user, so the token comes from
 * `gh auth token` and the file is written with it inline, gh's own format when
 * no keyring is present (the host has none).
 */
export function readGhLogin(home: string, env: NodeJS.ProcessEnv, now = Date.now()): string | null {
  const found = ghHosts(home, env);
  if (!found) return null;
  const { dir, hosts } = found;
  if (ghTokenInline(hosts)) return hosts;
  const token = ghKeychainToken(dir, hosts, env, now);
  if (!token) return null;
  const user = /^github\.com:[\s\S]*?^\s+user:\s*(\S+)/m.exec(hosts)?.[1];
  const protocol = /^github\.com:[\s\S]*?^\s+git_protocol:\s*(\S+)/m.exec(hosts)?.[1] ?? "https";
  return [
    "github.com:",
    ...(user ? ["    users:", `        ${user}:`, `            oauth_token: ${token}`] : []),
    `    git_protocol: ${protocol}`,
    `    oauth_token: ${token}`,
    ...(user ? [`    user: ${user}`] : []),
    "",
  ].join("\n");
}

const homeFile = (rel: string) => (home: string) => path.join(home, rel);

export const TOOL_AUTH_SOURCES: readonly AgentAuthSource[] = [
  { id: "gh", localPath: (h, e) => path.join(ghConfigDir(h, e), "hosts.yml"), remotePath: "~/.config/gh/hosts.yml", gate: presentLogin, read: readGhLogin },
  { id: "cloudflare", localPath: platformPath("Library/Preferences/cloudflare/config/default.json", ".config/cloudflare/config/default.json"), remotePath: "~/.config/cloudflare/config/default.json", gate: liveOAuthLogin("expiration_time") },
  { id: "wrangler", localPath: (h, e) => fs.existsSync(path.join(h, ".wrangler/config/default.toml")) ? path.join(h, ".wrangler/config/default.toml") : platformPath("Library/Preferences/.wrangler/config/default.toml", ".config/.wrangler/config/default.toml")(h), remotePath: "~/.wrangler/config/default.toml", gate: liveOAuthLogin("expiration_time", "toml") },
  { id: "convex", localPath: homeFile(".convex/config.json"), remotePath: "~/.convex/config.json", gate: presentLogin },
  { id: "aws-config", localPath: (h, e) => e.AWS_CONFIG_FILE || path.join(h, ".aws/config"), remotePath: "~/.aws/config", gate: presentLogin, remapHome: true, login: "aws" },
  { id: "aws-credentials", localPath: (h, e) => e.AWS_SHARED_CREDENTIALS_FILE || path.join(h, ".aws/credentials"), remotePath: "~/.aws/credentials", gate: presentLogin, login: "aws" },
  { id: "railway", localPath: homeFile(".railway/config.json"), remotePath: "~/.railway/config.json", gate: presentLogin, remapHome: true },
  { id: "fly", localPath: homeFile(".fly/config.yml"), remotePath: "~/.fly/config.yml", gate: presentLogin, remapHome: true },
  { id: "vercel", localPath: platformPath("Library/Application Support/com.vercel.cli/auth.json", ".local/share/com.vercel.cli/auth.json"), remotePath: "~/.local/share/com.vercel.cli/auth.json", gate: presentLogin },
  { id: "netlify", localPath: platformPath("Library/Preferences/netlify/config.json", ".config/netlify/config.json"), remotePath: "~/.config/netlify/config.json", gate: presentLogin },
  { id: "supabase", localPath: homeFile(".supabase/access-token"), remotePath: "~/.supabase/access-token", gate: presentLogin },
  { id: "stripe", localPath: (h, e) => path.join(e.XDG_CONFIG_HOME || path.join(h, ".config"), "stripe/config.toml"), remotePath: "~/.config/stripe/config.toml", gate: presentLogin, remapHome: true },
  { id: "expo", localPath: homeFile(".expo/state.json"), remotePath: "~/.expo/state.json", gate: presentLogin },
  { id: "kube", localPath: homeFile(".kube/config"), remotePath: "~/.kube/config", gate: presentLogin, remapHome: true },
  { id: "npm", localPath: homeFile(".npmrc"), remotePath: "~/.npmrc", gate: presentLogin, remapHome: true },
  { id: "netrc", localPath: homeFile(".netrc"), remotePath: "~/.netrc", gate: presentLogin },
  { id: "pgpass", localPath: homeFile(".pgpass"), remotePath: "~/.pgpass", gate: presentLogin },
  { id: "git-credentials", localPath: homeFile(".git-credentials"), remotePath: "~/.git-credentials", gate: presentLogin },
];

/**
 * gcloud keeps its login in a directory of small databases and JSON files; the
 * whole directory is the login, minus its logs and caches. The same path on
 * every OS.
 */
export const GCLOUD_LOGIN_DIR = ".config/gcloud";
const GCLOUD_SKIP = /^(?:logs|cache|surface_data|virtenv)(?:\/|$)|\.lock$|(?:^|\/)\.last_[^/]*$/;

export function collectGcloudLogin(home: string, env: NodeJS.ProcessEnv): AgentAuthFile[] {
  const root = env.CLOUDSDK_CONFIG || path.join(home, GCLOUD_LOGIN_DIR);
  const out: AgentAuthFile[] = [];
  const walk = (rel: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (GCLOUD_SKIP.test(child)) continue;
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) {
        const bytes = fs.readFileSync(path.join(root, child));
        if (bytes.length > 4 * 1024 * 1024) continue;
        out.push({ path: `~/${GCLOUD_LOGIN_DIR}/${child}`, content: bytes.toString("base64"), mode: 0o600, encoding: "base64" });
      }
    }
  };
  walk("");
  return out.some((f) => /(?:^|\/)(?:credentials\.db|application_default_credentials\.json)$/.test(f.path)) ? out : [];
}

// ---------------------------------------------------------------------------
// Which logins travel to one host (`cast hosts logins`)
// ---------------------------------------------------------------------------

/**
 * A host's login setting, stored on its registry entry: the logins left on the
 * laptop (`off`), or the only ones that travel (`only`). Missing means every
 * login, which is what hosts registered before the setting existed keep. The
 * Claude credential is not in it: it travels to every host. `aws` narrows the
 * aws login, while it travels, to named profiles (remote/awsProfiles.ts).
 * `also` names the opt-in logins turned on here: no other setting, "every
 * login" included, sends one of those unless `only` names it.
 */
export type HostLogins = ({ off: string[] } | { only: string[] }) & { aws?: AwsProfileSetting; also?: string[] };

/** The name a host's login setting calls this source by. */
export const hostLoginName = (s: AgentAuthSource) => s.login ?? s.id;

/** Every name a host's login setting accepts. */
export const HOST_LOGIN_NAMES: readonly string[] = [...new Set([...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES].map(hostLoginName)), "gcloud"];

/** The logins that travel only where they were turned on. */
export const OPT_IN_LOGINS: ReadonlySet<string> = new Set([...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES].filter((s) => s.optIn).map(hostLoginName));

/** The setting with its opt-in logins taken out, for a host other people can use. */
export function withoutOptInLogins(logins: HostLogins | undefined): HostLogins | undefined {
  if (!logins) return logins;
  const { also: _also, ...rest } = logins;
  return "only" in rest ? { ...rest, only: rest.only.filter((n) => !OPT_IN_LOGINS.has(n)) } : rest;
}

export function hostLoginTravels(logins: HostLogins | undefined, name: string): boolean {
  if (OPT_IN_LOGINS.has(name)) return !!logins && (!!logins.also?.includes(name) || ("only" in logins && logins.only.includes(name)));
  if (!logins) return true;
  return "only" in logins ? logins.only.includes(name) : !logins.off.includes(name);
}

/** A comma list from the command line as setting names; throws naming any it does not know. */
export function parseHostLoginNames(list: string): string[] {
  const names = [...new Set(list.split(",").map((n) => n.trim()).filter(Boolean))];
  const unknown = names.filter((n) => !HOST_LOGIN_NAMES.includes(n));
  if (unknown.length) throw new Error(`unknown login${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}; known: ${HOST_LOGIN_NAMES.join(", ")}`);
  return names;
}

/**
 * The setting `cast hosts logins` stores for its options, or `current`
 * itself when there is nothing to change. Throws on two options at once or
 * a name it does not know.
 */
export function hostLoginSetting(current: HostLogins | undefined, o: { off?: string; only?: string; on?: string; all?: boolean }): HostLogins | undefined {
  const given = (["off", "only", "on", "all"] as const).filter((k) => o[k] !== undefined && o[k] !== false);
  if (given.length > 1) throw new Error(`use one of --off, --only, --on and --all, not ${given.map((k) => `--${k}`).join(" and ")}`);
  // Which logins travel and which AWS profiles are separate choices: none of these options widens aws back to every profile.
  const aws = current?.aws ? { aws: current.aws } : {};
  const also = (names: string[]) => (names.length ? { also: names } : {});
  const kept = [...OPT_IN_LOGINS].filter((n) => hostLoginTravels(current, n));
  if (o.all) return { off: [], ...aws, ...also(kept) };
  if (o.off !== undefined) {
    const off = parseHostLoginNames(o.off);
    return { off: off.filter((n) => !OPT_IN_LOGINS.has(n)), ...aws, ...also(kept.filter((n) => !off.includes(n))) };
  }
  if (o.only !== undefined) return { only: parseHostLoginNames(o.only), ...aws };
  if (o.on === undefined) return current;
  const names = parseHostLoginNames(o.on);
  const turnedOn = names.filter((n) => OPT_IN_LOGINS.has(n));
  if (!current && !turnedOn.length) return current;
  if (current && "only" in current) return { only: [...new Set([...current.only, ...(current.also ?? []), ...names])], ...aws };
  return { off: (current?.off ?? []).filter((n) => !names.includes(n)), ...aws, ...also([...new Set([...kept, ...turnedOn])]) };
}

/** One kept file from the receiver (session-move parseAgentAuthReceiverOutput's `kept`), as the line that says why and what to do. */
export function keptLoginNote(kept: string): string {
  const owned = /^(.*) host-owned$/.exec(kept);
  if (owned) return `${owned[1]} kept: the host's own file, never pushed from this laptop (remove it there to let this laptop's login replace it)`;
  const pair = /^(.*) pair-kept$/.exec(kept);
  if (pair) return `${pair[1]} not sent: the host's other ~/.aws file is its own, and the two only change together`;
  const alone = /^(.*) pair-incomplete$/.exec(kept);
  if (alone) return `${alone[1]} is not on the host, so its other ~/.aws file stays as it is: the two only change together, and nothing is added there`;
  if (kept === "~/.aws other-profiles") return "~/.aws kept: the host holds another set of AWS profiles than this machine's setting for it, and its files and its setting stay as they are (cast hosts logins <host> shows both)";
  if (kept.endsWith(" not-there")) return `${kept.slice(0, -" not-there".length)} login not there, so not added`;
  const pinned = /^(.*) host-profile$/.exec(kept);
  if (pinned) return `${pinned[1]} kept: the host was given its own AWS profiles by a newer change on another machine (cast hosts logins <host> shows and changes this machine's setting)`;
  return `${kept} — the host's copy is newer; run codex login on this machine to re-own the grant`;
}

/** The setting in a few words, for `cast hosts ls`. */
export function describeHostLogins(logins: HostLogins | undefined): string {
  if (!logins) return "all";
  const aws = hostLoginTravels(logins, "aws") ? describeAwsProfiles(logins.aws) : "";
  const also = logins.also?.length ? `, plus ${logins.also.join(", ")}` : "";
  if ("only" in logins) return (logins.only.length ? `only ${logins.only.join(", ")}` : "none but claude") + aws + also;
  return (logins.off.length ? `all but ${logins.off.join(", ")}` : "all") + aws + also;
}

/** The exact filenames the daemon's fs.watch reacts to, per source directory. */
export const AGENT_AUTH_WATCH_FILES: ReadonlySet<string> = new Set(["auth.json", "oauth_creds.json", "google_accounts.json", "settings.json", ANTIGRAVITY_LOGIN_FILE]);

/** The directories the daemon watches for a login change (existing ones only). */
export function agentAuthWatchDirs(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs = new Set<string>();
  for (const s of AGENT_AUTH_SOURCES) dirs.add(path.dirname(s.localPath(home, env)));
  dirs.add(path.join(home, ".claude"));
  return [...dirs];
}

// ---------------------------------------------------------------------------
// settings.json env allow-list
// ---------------------------------------------------------------------------

const PROVIDER_ENV_NAMES: ReadonlySet<string> = new Set(PROVIDER_KEYS.flatMap((p) => p.envVars));
const API_KEY_NAME = /^[A-Z][A-Z0-9_]*_API_KEY$/;

export interface MirrorEnvRead {
  env: Record<string, string>;
  skipped: Array<{ key: string; reason: string }>;
}

/** Why a settings.json env key must not reach the host, or null when it may. */
export function mirrorEnvSkipReason(key: string, value: unknown, home: string): string | null {
  if (key === "ANTHROPIC_API_KEY") return "never mirrored (it would move every claude on the host off the subscription)";
  if (MIRROR_EXCLUDED_ENV_VARS.includes(key)) return "codecast-owned";
  if (key === "CLAUDE_CONFIG_DIR") return "laptop path";
  if (/_BASE_URL$/.test(key)) return "routing";
  if (/PROXY/i.test(key)) return "proxy";
  if (!API_KEY_NAME.test(key) && !PROVIDER_ENV_NAMES.has(key)) return "not a provider key";
  if (typeof value !== "string") return "not a string";
  if (!value) return "empty";
  if (home && value.includes(home)) return "contains the laptop home";
  if (value.startsWith("/")) return "a path";
  if (/localhost|127\.0\.0\.1/.test(value)) return "loopback";
  return null;
}

/**
 * The provider-key slice of the laptop's ~/.claude/settings.json env: keys
 * named `*_API_KEY` or listed in the provider-key registry, minus
 * ANTHROPIC_API_KEY (providerKeyLaunch.ts: it silently moves a claude off
 * the subscription), base URLs, proxies, config dirs and codecast's own
 * vars; values that are paths, loopback or contain the laptop home stay.
 * `{}` for an absent or unparseable file.
 */
export function readClaudeSettingsEnvForMirror(home: string): MirrorEnvRead {
  const out: MirrorEnvRead = { env: {}, skipped: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf-8"));
  } catch {
    return out;
  }
  if (!isObject(parsed) || !isObject(parsed.env)) return out;
  for (const [key, value] of Object.entries(parsed.env)) {
    const reason = mirrorEnvSkipReason(key, value, home);
    if (reason) out.skipped.push({ key, reason });
    else out.env[key] = value as string;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The bundle
// ---------------------------------------------------------------------------

export interface CollectOptions {
  home: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  userId: string;
  deviceId: string;
  codexTrustPaths?: string[];
  /** Leave the settings.json env out (a trust-only bundle). */
  withClaudeEnv?: boolean;
  /** The host's login setting: a login it leaves out is neither shipped nor withdrawn. Missing = every login. */
  logins?: HostLogins;
  /** The host's home: a tool login that names laptop paths is rewritten to it; without it those logins ship as they are. */
  hostHome?: string;
}

export interface CollectedBundle {
  bundle: AgentAuthBundle;
  skipped: Array<{ id: string; reason: string }>;
  /** settings.json env keys left behind, with why. */
  envSkipped: Array<{ key: string; reason: string }>;
}

/** The file's text (through a symlink: a dotfile-managed auth file is still the login), "missing", or "not a regular file". */
function readIfFile(file: string): { text: string } | "missing" | "not a regular file" {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return "not a regular file";
    return { text: fs.readFileSync(file, "utf-8") };
  } catch {
    return "missing";
  }
}

function localAwsText(home: string, env: NodeJS.ProcessEnv): [config: string | null, credentials: string | null] {
  const text = (id: string) => {
    const read = readIfFile(TOOL_AUTH_SOURCES.find((s) => s.id === id)!.localPath(home, env));
    return typeof read === "string" ? null : read.text;
  };
  return [text("aws-config"), text("aws-credentials")];
}

export function readLocalAwsProfileNames(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return awsProfileNames(...localAwsText(home, env));
}

/** The aws login holding only `profiles`, by source id, or why it cannot be sent. */
export function readHostAwsProfiles(profiles: readonly string[], home: string, env: NodeJS.ProcessEnv = process.env): { files: Record<string, string> } | { refused: string } {
  const r = awsProfileFiles(...localAwsText(home, env), profiles);
  return "refused" in r ? r : { files: { "aws-config": r.config, "aws-credentials": r.credentials } };
}

/**
 * Everything worth pushing right now. A source with no local file lands in
 * `absent`: the receiver removes the host's copy only when THIS device was
 * the one that pushed it (the host's agent-auth-origin.json records the
 * pushing device per path), so a laptop `codex logout` logs the host out of
 * the grant it pushed, while a second laptop of the same user, or a login
 * made on the host itself, is never deleted by a laptop that lacks the file.
 * A present file its gate refuses is SKIPPED — reported, and the host keeps
 * whatever it has.
 */
export function collectAgentAuthBundle(opts: CollectOptions): CollectedBundle {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const files: AgentAuthFile[] = [];
  const absent: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const shipped = new Set<string>();
  const awsSetting = hostLoginTravels(opts.logins, "aws") ? opts.logins?.aws : undefined;
  const awsOnly = awsSetting?.profiles ? readHostAwsProfiles(awsSetting.profiles, opts.home, env) : undefined;
  for (const source of [...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES]) {
    if (!hostLoginTravels(opts.logins, hostLoginName(source))) continue;
    const only = hostLoginName(source) === "aws" ? awsOnly : undefined;
    if (only && "refused" in only) { skipped.push({ id: source.id, reason: only.refused }); continue; }
    const read = only ? { text: only.files[source.id]! } : readIfFile(source.localPath(opts.home, env));
    if (read === "missing") { absent.push(source.remotePath); continue; }
    if (typeof read === "string") { skipped.push({ id: source.id, reason: read }); continue; }
    const text = source.read ? source.read(opts.home, env) : read.text;
    if (text === null) { skipped.push({ id: source.id, reason: "no login" }); continue; }
    if (source.remapHome && !opts.hostHome && text.includes(opts.home)) { skipped.push({ id: source.id, reason: "names laptop paths and no host home was given" }); continue; }
    const raw = source.remapHome && opts.hostHome ? remapHome(text, opts.home, opts.hostHome) : text;
    // One file that still names the laptop's home stays behind on its own. As a
    // whole-bundle refusal (assertNoLaptopPaths) the trust store's laptop paths
    // kept every login, Codex's included, off every host: the line's review
    // hands there failed with 401 (union-line-1 to 5, 2026-10-23).
    if (opts.home && opts.home !== "/" && raw.includes(opts.home)) { skipped.push({ id: source.id, reason: "names laptop paths" }); continue; }
    if (source.requires && !shipped.has(source.requires)) { skipped.push({ id: source.id, reason: `${source.requires} not shipped` }); continue; }
    const gate = source.gate(raw, now);
    if (gate.ship === null) { skipped.push({ id: source.id, reason: gate.reason ?? "not pushable" }); continue; }
    shipped.add(source.id);
    files.push({ path: source.remotePath, content: gate.ship, mode: 0o600, ...(gate.lastRefresh !== undefined ? { last_refresh: gate.lastRefresh } : {}), ...(gate.grant ? { grant: gate.grant } : {}) });
  }
  // One narrowed file without the other would leave the host's old one beside it: send both or neither.
  const awsWhole = !awsOnly || (shipped.has("aws-config") && shipped.has("aws-credentials"));
  if (!awsWhole) files.splice(0, files.length, ...files.filter((f) => !f.path.startsWith("~/.aws/")));
  if (hostLoginTravels(opts.logins, "gcloud")) files.push(...collectGcloudLogin(opts.home, env));
  const bundle: AgentAuthBundle = {
    origin: { user_id: opts.userId, device_id: opts.deviceId, pushed_at: new Date(now).toISOString() },
    files,
    absent,
    codexTrustPaths: [...(opts.codexTrustPaths ?? [])],
    ...(awsSetting && awsWhole ? { awsPin: awsSetting } : {}),
  };
  let envSkipped: Array<{ key: string; reason: string }> = [];
  if (opts.withClaudeEnv !== false) {
    const read = readClaudeSettingsEnvForMirror(opts.home);
    bundle.claudeEnv = read.env;
    envSkipped = read.skipped;
  }
  return { bundle, skipped, envSkipped };
}

/** A trust-only bundle: no files, no env, no stamp on the host — just the trust table(s). */
export function trustOnlyBundle(origin: { userId: string; deviceId: string }, paths: string[], now = Date.now()): AgentAuthBundle {
  return { origin: { user_id: origin.userId, device_id: origin.deviceId, pushed_at: new Date(now).toISOString() }, files: [], absent: [], codexTrustPaths: [...paths] };
}

/** sha256 of a canonical serialization (sorted, without pushed_at) — the daemon's change signal. */
export function bundleHash(bundle: AgentAuthBundle): string {
  const canonical = {
    user_id: bundle.origin.user_id,
    device_id: bundle.origin.device_id,
    files: [...bundle.files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => ({ path: f.path, content: f.grant ?? f.content, mode: f.mode, last_refresh: f.last_refresh ?? null })),
    absent: [...bundle.absent].sort(),
    claudeEnv: bundle.claudeEnv ? Object.keys(bundle.claudeEnv).sort().map((k) => [k, bundle.claudeEnv![k]]) : null,
    codexTrustPaths: [...bundle.codexTrustPaths].sort(),
    ...(bundle.awsPin ? { awsPin: [bundle.awsPin.profiles, bundle.awsPin.set_at] } : {}),
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * Defense in depth behind the env allow-list: no laptop home path may leave
 * in an env value or a file body. Trust paths are host paths by
 * construction and are not checked (a Linux laptop and the host can share
 * `/home/<user>`).
 */
export function assertNoLaptopPaths(bundle: AgentAuthBundle, home: string): void {
  if (!home || home === "/") return;
  for (const [k, v] of Object.entries(bundle.claudeEnv ?? {})) {
    if (v.includes(home)) throw new Error(`env ${k} carries the laptop home path`);
  }
  for (const f of bundle.files) {
    if (f.content.includes(home)) throw new Error(`${f.path} carries the laptop home path`);
  }
}

/** The bundle's one-line description for logs: which harnesses ship. */
export function describeBundle(bundle: AgentAuthBundle): string {
  const ids = [...new Set(bundle.files.map((f) => [...AGENT_AUTH_SOURCES, ...TOOL_AUTH_SOURCES].find((s) => s.remotePath === f.path)?.id ?? (f.path.startsWith(`~/${GCLOUD_LOGIN_DIR}/`) ? "gcloud" : f.path)))].filter((id) => id !== "gemini-accounts" && !id.startsWith("antigravity-session"));
  const env = bundle.claudeEnv ? Object.keys(bundle.claudeEnv).length : 0;
  return `${ids.length ? ids.join(", ") : "no logins"}${env ? `, ${env} env key${env === 1 ? "" : "s"}` : ""}${bundle.codexTrustPaths.length ? `, trust ${bundle.codexTrustPaths.length}` : ""}`;
}

// ---------------------------------------------------------------------------
// The daemon's per-host plan
// ---------------------------------------------------------------------------

export function agentAuthHostKey(host: RemoteHost): string {
  return `${host.user}@${host.address}`;
}

/**
 * Which hosts a tick pushes to. `lastByHost` is keyed by user@address and
 * holds the hash LAST ATTEMPTED per host (success or failure): a hash-gated
 * tick skips hosts that already got this bundle (and hosts whose last try
 * of this very bundle failed — a push that retried every minute would keep
 * a broken box awake); a periodic tick pushes to every host. A host that
 * came back on a new address has no entry and is pushed.
 */
/**
 * The daemon's hosts in groups that share one bundle: the same home (a tool
 * login naming laptop paths is rewritten to it) and the same login setting.
 * `homeOf` is session-move's remoteHome (a value import of it here would be a cycle).
 */
export function agentAuthPushGroups(hosts: RemoteHost[], homeOf: (h: RemoteHost) => string): Array<{ key: string; hostHome: string; logins?: HostLogins; hosts: RemoteHost[] }> {
  const groups = new Map<string, { key: string; hostHome: string; logins?: HostLogins; hosts: RemoteHost[] }>();
  for (const h of hosts) {
    const hostHome = homeOf(h);
    const key = JSON.stringify([hostHome, h.logins ?? null]);
    const g = groups.get(key) ?? { key, hostHome, ...(h.logins ? { logins: h.logins } : {}), hosts: [] };
    g.hosts.push(h);
    groups.set(key, g);
  }
  return [...groups.values()];
}

export function planAgentAuthPush(hosts: RemoteHost[], hash: string, lastByHost: ReadonlyMap<string, string>, opts: { onlyIfChanged?: boolean } = {}): RemoteHost[] {
  if (!opts.onlyIfChanged) return [...hosts];
  return hosts.filter((h) => lastByHost.get(agentAuthHostKey(h)) !== hash);
}

// ---------------------------------------------------------------------------
// Installed client versions (for provisioning the same CLIs on the host)
// ---------------------------------------------------------------------------

/**
 * Every launchable agent whose login the bundle ships gets its CLI too: a
 * cloud session with `--agent opencode` must not find an auth file and no binary.
 */
// Each entry is the client's BINARY name, which every user of this list probes
// (`<bin> --version`, ~/.local/bin/<bin>): Antigravity's is `agy`.
export type InstallableClient = "claude" | "codex" | "gemini" | "grok" | "opencode" | "pi" | "agy";
export const INSTALLABLE_CLIENTS: readonly InstallableClient[] = ["claude", "codex", "gemini", "grok", "opencode", "pi", "agy"];

/** The first `x.y.z` in a `--version` output ("2.1.263 (Claude Code)", "codex-cli 0.153.4"). */
export function parseClientVersion(out: string): string | undefined {
  return /\d+\.\d+\.\d+/.exec(out)?.[0];
}

/**
 * `<bin> --version` for each agent CLI on this laptop's spawn PATH
 * (agentSpawnPath: the daemon's launchd PATH lacks every install dir; opencode
 * and grok install into their own ~/.opencode/bin and ~/.grok/bin);
 * absent binaries are left out. `opts.path` replaces the PATH entirely
 * (tests: a dir of stubs).
 */
export function readInstalledClientVersions(opts: { path?: string; env?: NodeJS.ProcessEnv } = {}): Partial<Record<InstallableClient, string>> {
  const out: Partial<Record<InstallableClient, string>> = {};
  const home = (opts.env ?? process.env).HOME;
  const spawnEnv = { ...(opts.env ?? process.env), PATH: opts.path ?? agentSpawnPath(home && `${home}/.opencode/bin`, home && `${home}/.grok/bin`) };
  for (const bin of INSTALLABLE_CLIENTS) {
    const found = whichBin(bin, spawnEnv.PATH);
    if (!found) continue;
    const r = spawnSync(found, ["--version"], { encoding: "utf-8", env: spawnEnv, timeout: 15_000 });
    const version = parseClientVersion(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
    if (version) out[bin] = version;
  }
  return out;
}

/** The laptop's home for the bundle: $HOME first (bun caches os.homedir() at startup). */
export function laptopHome(): string {
  return process.env.HOME || os.homedir();
}
