// What an extra server is told of this machine's account and machine level data, field by field.
//
// Every category here is an allowlist: the output is rebuilt from the keys named below, so a field a collector
// adds later reaches no server until it is written into this file and into docs/architecture/multi-server.md
// ("Sharing"). Nothing is "whatever the default server gets". The values are the collectors' own (the same
// inventories the default server's heartbeat carries), read after the daemon has collected them.
//
//   models        clients{ <client>: [model id] }
//   profiles      per agent: profiles[{ id, models[{ id, name? }] }], can_launch, live_profile; a Codex profile named after its account's email is left out
//   capabilities  user-scope items[{ kind, name, slug?, scope, enabled, installed?, client? }]: no hooks, no descriptions
//   settings      hooks_enabled, subagents_per_machine
//   resources     the machine sample, processes, groups and waiting jobs, each rebuilt field by field, minus the folder a process's data lives in
//
// Delivery rides the lane's own heartbeat (lanes.ts), except `resources`, which stays on the router's resource
// report (routedSync.ts) and is only skipped for a server that is not shared it.
//
// Loaded by dynamic import only: the daemon's static graph is at its ceiling.

import * as crypto from "node:crypto";
import { normalizeSubagentCaps, type MachineResourceSnapshot } from "@codecast/shared/contracts";
import { MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE, MAX_CLAUDE_PROVIDER_PROFILES, isClaudeProviderModelId, isClaudeProviderModelName, isClaudeProviderProfileId } from "@codecast/shared/contracts/modelOptions";
import { MAX_CODEX_MODELS_PER_PROFILE, MAX_CODEX_PROFILES, isCodexModelId, isCodexModelName, isCodexProfileId } from "@codecast/shared/contracts/codexProfile";
import { MAX_OPENCODE_MODELS_PER_PROFILE, MAX_OPENCODE_MODELS_TOTAL, MAX_OPENCODE_PROFILES, isOpencodeModelId, isOpencodeModelName, isOpencodeProfileId } from "@codecast/shared/contracts/opencodeProfile";
import { normalizeProfileInventory, type ProfileInventoryRules } from "@codecast/shared/contracts/profileInventory";
import { sharedCategories, type ShareCategory } from "./share.js";

/** What an extra server's lane can read of this machine, as the collectors hold it now (raw: the allowlists below run on it). */
export type ShareSources = {
  models(): unknown | Promise<unknown>;
  /** Each agent's profile inventory, after its first collection. */
  profiles(): Promise<{ claude?: unknown; codex?: unknown; opencode?: unknown }>;
  capabilities(): unknown | Promise<unknown>;
  /** The machine's settings, from the same helpers the default heartbeat's settings are built with. */
  settings(): unknown | Promise<unknown>;
};

/** Sources that hold nothing: what a lane is given when the daemon gave it none. Nothing is sent, and every profile is unknown. */
export const NO_SOURCES: ShareSources = { models: () => undefined, profiles: async () => ({}), capabilities: () => undefined, settings: () => undefined };

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const hashOf = (value: unknown): string => crypto.createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 16);
const at = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

// ---------------------------------------------------------------- models

const MAX_MODELS_PER_CLIENT = 800;
const CLIENT_ID = /^[a-z][a-z0-9_-]{0,31}$/;

/** A model id that names no host: `provider/model` is allowed (the provider is one plain word, which is what the inventories hold), a `host:port` or a dotted provider before the slash is not. */
export function plainModelId(id: string): boolean {
  if (/:\d{2,5}(?:\/|$)/.test(id)) return false;
  const slash = id.indexOf("/");
  return slash < 0 || /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id.slice(0, slash));
}

const safeModelId = (id: string): boolean => isClaudeProviderModelId(id) && plainModelId(id);
/** A model's label may not carry an address either. */
const safeModelName = (isName: (name: string) => boolean) => (name: string): boolean => isName(name) && !/:\d{2,5}(?:\/|$)/.test(name);

/** Model ids per client, and nothing else: an id passes the same rule a profile's model does (no URL, no ARN, no dot segment, no host:port), so no path or address rides along. */
export function shareModels(raw: unknown): { hash: string; collected_at: number; clients: Record<string, string[]> } | undefined {
  if (!isRecord(raw) || !isRecord(raw.clients)) return undefined;
  const clients: Record<string, string[]> = {};
  for (const [client, ids] of Object.entries(raw.clients)) {
    if (!CLIENT_ID.test(client) || !Array.isArray(ids)) continue;
    const kept = [...new Set(ids.filter((id): id is string => typeof id === "string" && safeModelId(id)))].slice(0, MAX_MODELS_PER_CLIENT);
    if (kept.length > 0) clients[client] = kept;
  }
  if (Object.keys(clients).length === 0) return undefined;
  return { hash: hashOf(clients), collected_at: at(raw.collected_at), clients };
}

// ---------------------------------------------------------------- profiles

export type ProfileAgent = "claude" | "codex" | "opencode";

const RULES: Record<ProfileAgent, ProfileInventoryRules> = {
  claude: { maxProfiles: MAX_CLAUDE_PROVIDER_PROFILES, maxModels: MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE, isId: isClaudeProviderProfileId, isModelId: safeModelId, isModelName: safeModelName(isClaudeProviderModelName) },
  codex: { maxProfiles: MAX_CODEX_PROFILES, maxModels: MAX_CODEX_MODELS_PER_PROFILE, isId: isCodexProfileId, isModelId: (id) => isCodexModelId(id) && plainModelId(id), isModelName: safeModelName(isCodexModelName) },
  opencode: { maxProfiles: MAX_OPENCODE_PROFILES, maxModels: MAX_OPENCODE_MODELS_PER_PROFILE, maxModelsTotal: MAX_OPENCODE_MODELS_TOTAL, isId: isOpencodeProfileId, isModelId: (id) => isOpencodeModelId(id) && plainModelId(id), isModelName: safeModelName(isOpencodeModelName) },
};

export type SharedProfiles = { hash: string; collected_at: number; profiles: Array<{ id: string; models: Array<{ id: string; name?: string }> }>; can_launch?: boolean; live_profile?: true; models_short?: string[] };

/** The ids of an inventory's profiles that are named after the account's own email, as the collector marked them (`autoNamed`). */
const autoNamedOf = (raw: unknown): Set<string> => new Set(isRecord(raw) && Array.isArray(raw.autoNamed) ? raw.autoNamed.filter((id): id is string => typeof id === "string") : []);

/** What a person is told of a profile left out of the report. */
export const WITHHELD_REASON = "named after the account's email, rename it to share it";

/**
 * One agent's profile inventory as a server shared `profiles` sees it: each profile's id (its display label) and its models'
 * ids and labels, and whether this machine can launch under them. The report is rebuilt from those keys with the rules the
 * server applies itself, so a model alias, an account, a config dir, a path or a key a collector holds never leaves.
 * A profile's id is what the person named it, except a saved Codex account that `codex login` named for its email's local
 * part (codexAccounts.ts autoSaveActiveCodexProfile): the Codex collector marks those in `autoNamed`
 * (codexProfileInventory.ts codexAutoNamedIds) and they are left out here, never sent, never launchable by a server that was
 * not told of them. The person renames the profile to share it.
 */
export function shareProfiles(agent: ProfileAgent, raw: unknown): SharedProfiles | undefined {
  const norm = normalizeProfileInventory(raw, RULES[agent]);
  if (!norm) return undefined;
  const held = autoNamedOf(raw);
  const profiles = norm.profiles.filter((p) => !held.has(p.id)).map((p) => ({ id: p.id, models: p.models.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}) })) }));
  // Lists cut short on a held machine say so to every server, which then keeps the models it knew (opencodeProfileInventory.ts).
  const named: unknown = (raw as { models_short?: unknown }).models_short;
  const short = Array.isArray(named) ? profiles.map((p) => p.id).filter((id) => named.includes(id)) : [];
  return { hash: hashOf(short.length ? [profiles, short] : profiles), collected_at: norm.collected_at, profiles, ...(norm.can_launch ? { can_launch: true as const } : {}), ...(norm.live_profile ? { live_profile: true as const } : {}), ...(short.length ? { models_short: short } : {}) };
}

/** The profile ids each agent's server is sent, and the machine's own that were left out (named after an account's email): what `cast server share` and `ls` show a person. */
export type ShownProfiles = Record<ProfileAgent, { ids: string[]; withheld: number; withheldIds: string[] }>;

export function shownProfiles(raw: { claude?: unknown; codex?: unknown; opencode?: unknown }): ShownProfiles {
  const one = (agent: ProfileAgent): { ids: string[]; withheld: number; withheldIds: string[] } => {
    const held = autoNamedOf(raw[agent]);
    const withheldIds = (normalizeProfileInventory(raw[agent], RULES[agent])?.profiles ?? []).map((p) => p.id).filter((id) => held.has(id));
    return { ids: shareProfiles(agent, raw[agent])?.profiles.map((p) => p.id) ?? [], withheld: withheldIds.length, withheldIds };
  };
  return { claude: one("claude"), codex: one("codex"), opencode: one("opencode") };
}

// ---------------------------------------------------------------- capabilities

const MAX_CAPABILITIES = 1500;
/** A name is plain words: no `@` (a plugin's marketplace, an email), no `/` or `\\` or `~` (a path), no `=` (an option), at most single spaces. */
const IDENTITY = /^[A-Za-z0-9](?:[A-Za-z0-9._:+()-]| (?! |$)){0,79}$/;
/** The one slug the collectors write: `builtin/<catalog slug>`. */
const SLUG = /^builtin\/[a-z0-9][a-z0-9._-]{0,119}$/;
const KIND = /^[a-z][a-z0-9_-]{0,39}$/;
const CLIENT = /^[a-z][a-z0-9_-]{0,39}$/;
/**
 * What a key or a token looks like inside a name: a vendor's key shape (`sk-`/`pk_`/`rk-` and a long tail, a GitHub token,
 * a Slack token, an AWS key id, a JWT), a URL or a long unbroken run. A prefix alone is not a key: `skill-creator`,
 * `sketchbook` and `pkg-update` are names, so each shape needs the separator and the length the real key has.
 */
const SECRET_SHAPED = /(?:^|[\s._:+()-])(?:(?:sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}|xox[a-z]-[A-Za-z0-9-]{8,}|akia[A-Z0-9]{12,}|eyj[A-Za-z0-9_-]{10,})|:\/\/|www\.|(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}/i;
const UNSAFE_TEXT = /\/\/|\x00|^arn:/i;

export type SharedCapabilities = { hash: string; collected_at: number; items: Array<Record<string, unknown>>; marketplaces: [] };

/** A name as an app may be told it: a plugin loses its `@marketplace`, and a name that is not plain words, or looks like a key, a URL or a path, is null. */
function sharedName(kind: string, name: string): string | null {
  const bare = kind === "plugin" ? name.replace(/@.*$/, "") : name;
  return IDENTITY.test(bare) && !UNSAFE_TEXT.test(bare) && !SECRET_SHAPED.test(bare) ? bare : null;
}

/**
 * The home-scope capability items as a server shared `capabilities` sees them: what an app needs to offer the choice (kind,
 * name, slug, scope, whether it is on, installed, which client it belongs to). Not the file that defines it (`source`), not
 * `meta` (a plugin's marketplace, an MCP server's command or address), not a skill's body, not the marketplaces, and no
 * description: it is free text a person wrote in a file, and the apps list an item by its name. Hooks are not shared at all:
 * a hook's name is built from its command (`<event> <script name>`), which can carry any argument, and an event alone names
 * nothing a person chooses. A plugin is named without its marketplace. An item that is not user scope is left out (the
 * collector reads the home directory alone; this keeps it so).
 */
export function shareCapabilities(raw: unknown): SharedCapabilities | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const items: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const row of raw.items) {
    if (items.length >= MAX_CAPABILITIES) break;
    if (!isRecord(row) || row.scope !== "user") continue;
    const { kind } = row;
    if (typeof kind !== "string" || !KIND.test(kind) || kind === "hook" || typeof row.name !== "string") continue;
    const name = sharedName(kind, row.name);
    if (!name) continue;
    const slug = typeof row.slug === "string" && SLUG.test(row.slug) ? row.slug : undefined;
    const client = typeof row.client === "string" && CLIENT.test(row.client) ? row.client : undefined;
    const key = `${kind}\0${name}\0${client ?? ""}\0${row.enabled !== false}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind, name, ...(slug ? { slug } : {}), scope: "user", enabled: row.enabled !== false, ...(typeof row.installed === "boolean" ? { installed: row.installed } : {}), ...(client ? { client } : {}) });
  }
  return { hash: hashOf(items), collected_at: at(raw.collected_at), items, marketplaces: [] };
}

// ---------------------------------------------------------------- settings

export type SharedSettings = { hooks_enabled?: boolean; subagents_per_machine?: number };

/**
 * The settings a server shared `settings` sees, the two an app reads when it offers to start a session here: whether
 * this machine's hooks are installed (a session started here only reports its status through them) and the cap on
 * workers per machine (the server's start queue judges every start against it). Not the snippet flags, stable mode,
 * the Codex reset-credit switch, auto update or the session trailer: none of them decides whether a start works.
 */
export function shareSettings(raw: unknown): SharedSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const out: SharedSettings = {};
  if (typeof raw.hooks_enabled === "boolean") out.hooks_enabled = raw.hooks_enabled;
  if (typeof raw.subagents_per_machine === "number") out.subagents_per_machine = normalizeSubagentCaps({ per_machine: raw.subagents_per_machine }).per_machine;
  return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------- resources

const POINT_KEYS = ["at", "cpuPercent", "memoryTotal", "memoryAvailable", "memoryAvailableIsEstimate", "compressedBytes", "swapUsedBytes", "pressure", "load1", "logicalCpus", "processCount", "threadCount", "diskReadBytesPerSecond", "diskWriteBytesPerSecond", "networkReceivedBytesPerSecond", "networkSentBytesPerSecond", "diskFreeBytes", "governor"] as const;
const PROCESS_KEYS = ["pid", "ppid", "startedAt", "name", "kind", "cpu", "rss", "sessionId", "sharedSessionIds", "detached", "background"] as const;
const GROUP_KEYS = ["kind", "cpu", "rss", "processCount"] as const;
const JOB_KEYS = ["kind", "project", "conversationId", "at"] as const;
/** The report's own top-level fields beside the lists below, as the server's `resourceSnapshot` validator names them. */
const SNAPSHOT_KEYS = ["version", "deviceId", "platform", "omittedProcessCount", "collectionDurationMs", "processesAt"] as const;

/** A copy of `row` holding only the named keys, those it has. */
const pick = (row: object, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(keys.filter((k) => (row as Record<string, unknown>)[k] !== undefined).map((k) => [k, (row as Record<string, unknown>)[k]]));

/**
 * The resource report as a server shared `resources` sees it, rebuilt field by field from the keys the server's route
 * reads (convex machineResourcesSchema.ts), so a field a later `MachineResourceSnapshot`, `ResourcePoint`, `ResourceProcess`,
 * `ResourceGroup` or `WaitingJob` gains reaches no extra server until it is named here and in the note ("Sharing").
 * routedSync has already narrowed it to the server's own sessions. Decisions:
 *   - a process's `localData` keeps `bytes` and `files`; `root`, the folder its big files live in, goes out empty (the
 *     route's validator asks for the string, and the place stays on this machine);
 *   - `limitations` is kept: fixed sentences the collector writes about its own adapter (no path, no account), and
 *     the route requires the list; a non-string entry is dropped;
 *   - `deviceId` and `platform` are kept: the route keys the machine row by them;
 *   - `waitingJobs` keeps `kind`, `project` (the typecheck project's name), `conversationId` (the server's own
 *     conversation, narrowed by routedSync) and `at`.
 * Every other key is dropped, whatever it holds.
 */
export function shareResources(snapshot: MachineResourceSnapshot): MachineResourceSnapshot {
  const jobs = snapshot.waitingJobs?.map((j) => pick(j, JOB_KEYS));
  return {
    ...pick(snapshot, SNAPSHOT_KEYS),
    sample: pick(snapshot.sample, POINT_KEYS),
    processes: snapshot.processes.map((p) => ({ ...pick(p, PROCESS_KEYS), ...(p.localData ? { localData: { bytes: p.localData.bytes, files: p.localData.files, root: "" } } : {}) })),
    groups: snapshot.groups.map((g) => pick(g, GROUP_KEYS)),
    limitations: snapshot.limitations.filter((l): l is string => typeof l === "string"),
    ...(jobs ? { waitingJobs: jobs } : {}),
  } as unknown as MachineResourceSnapshot;
}

// ---------------------------------------------------------------- the lane heartbeat

/** What the lane's heartbeat carries for each category, under the field names the server's heartbeat route reads. */
export const WIRE_FIELDS: Record<Exclude<ShareCategory, "resources">, readonly string[]> = {
  profiles: ["claude_profiles", "codex_profiles", "opencode_profiles"],
  models: ["model_inventory"],
  capabilities: ["capability_state"],
  settings: ["settings"],
};

/** An unchanged report is sent again after this long, so a server that was upgraded since it last heard learns it (the default's floor). */
export const RESEND_MS = 60 * 60 * 1000;

/** What a lane has told its server, per heartbeat field: the hash it sent and when. Dropped for a category once it is not shared, so sharing it again sends it whole. */
export type SentState = Map<string, { hash: string; at: number }>;

/** The hash a field holds once its server was told the category is gone (an empty profiles report). */
const WITHDRAWN = "withdrawn";

/** What the profiles heartbeat fields carry when the category stops being shared: no profile, and nothing this machine can launch, so a server's apps stop offering them. */
const emptyProfiles = (now: number): SharedProfiles => ({ hash: hashOf([]), collected_at: now, profiles: [], can_launch: false });

/**
 * The fields of a lane's heartbeat for the categories its server is shared right now, each only when it changed
 * since this lane last sent it (or the hourly floor is due). `commit` records what was sent once the server took the beat.
 * A category that is not shared is absent, and forgotten, so no restart is needed to stop it or to start it again. The one
 * exception is `profiles`: a server that was sent them is sent one empty report (no profile, `can_launch` off) when they
 * are removed, so its apps stop offering them. The other categories are not withdrawn: a server keeps what it stored.
 */
export async function shareFields(share: readonly string[] | undefined, sources: ShareSources, sent: SentState, now: number = Date.now()): Promise<{ fields: Record<string, unknown>; commit: () => void }> {
  const on = sharedCategories(share);
  const fields: Record<string, unknown> = {};
  const hashes = new Map<string, string>();
  const offer = (name: string, value: { hash: string } | SharedSettings | undefined): void => {
    if (!value) return;
    const hash = "hash" in value && typeof value.hash === "string" ? value.hash : hashOf(value);
    const last = sent.get(name);
    if (last && last.hash === hash && now - last.at < RESEND_MS) return;
    fields[name] = value;
    hashes.set(name, hash);
  };
  for (const [category, names] of Object.entries(WIRE_FIELDS)) {
    if (on.has(category as ShareCategory)) continue;
    for (const n of names) {
      const last = sent.get(n);
      if (category === "profiles" && last && last.hash !== WITHDRAWN) { fields[n] = emptyProfiles(now); hashes.set(n, WITHDRAWN); } else if (last?.hash !== WITHDRAWN) sent.delete(n);
    }
  }
  // A collector that fails leaves its category out of this beat: presence and the other categories still go.
  const guarded = async (run: () => void | Promise<void>): Promise<void> => { try { await run(); } catch { /* the next beat asks again */ } };
  if (on.has("models")) await guarded(async () => offer("model_inventory", shareModels(await sources.models())));
  if (on.has("profiles")) {
    await guarded(async () => {
      const raw = await sources.profiles();
      offer("claude_profiles", shareProfiles("claude", raw.claude));
      offer("codex_profiles", shareProfiles("codex", raw.codex));
      offer("opencode_profiles", shareProfiles("opencode", raw.opencode));
    });
  }
  if (on.has("capabilities")) await guarded(async () => offer("capability_state", shareCapabilities(await sources.capabilities())));
  if (on.has("settings")) await guarded(async () => offer("settings", shareSettings(await sources.settings())));
  return { fields, commit: () => { for (const [name, hash] of hashes) sent.set(name, { hash, at: now }); } };
}

// ---------------------------------------------------------------- admission of a profile

/** The commands that carry a profile of their own, and the argument each agent's profile rides in. */
export const PROFILE_ARGS: Record<ProfileAgent, string> = { claude: "claude_profile", codex: "codex_profile", opencode: "opencode_profile" };
/** The lane commands that name a profile in their arguments: a start, and a resume or fork (which carry the one the conversation has). */
export const PROFILE_COMMANDS: ReadonlySet<string> = new Set(["start_session", "resume_session", "fork_session"]);

/**
 * The commands that name one of this machine's saved Claude accounts (ccAccounts.ts), and the arguments they name it in.
 * A start, resume or fork launches the session on the account (`cc_account`). The other commands that name an account
 * (`switch_account`, `start_login`, `save_as`) are not lane commands at all (LANE_COMMANDS): only the default server runs
 * them. Saved accounts are not part of any shared category (the profiles inventory holds provider profiles, saved Codex
 * accounts and OpenCode ones), so an extra server may name none of them.
 */
export const ACCOUNT_ARGS: Readonly<Record<string, readonly string[]>> = {
  start_session: ["cc_account"], resume_session: ["cc_account"], fork_session: ["cc_account"],
};

/** A profile's id is a label the person gave it: quoted when it is one of the plain shapes, never an arbitrary string from a command. */
const label = (id: string): string => (isClaudeProviderProfileId(id) || isCodexProfileId(id) ? `"${id}"` : "a profile");

/** The profile inventory of an agent was not collected yet (boot, an unreadable index): the answer is not "no", it is "ask again". */
export class ProfileInventoryPendingError extends Error {
  constructor(readonly agent: ProfileAgent, readonly server: string) {
    super(`the ${agent} profiles of this machine are not collected yet`);
  }
}

/** How long a command or a launch waits for an agent's profiles to be collected before it is answered with a refusal. */
export const PROFILE_WAIT_MS = 30_000;
const PROFILE_POLL_MS = 250;

/** What is said of an inventory that stayed uncollected past the wait: the profiles could not be read, so what a server may use of them is unknown. */
export const inventoryUnreadable = (server: string, agent: ProfileAgent): string => `the ${agent} profiles of this machine could not be read, so it is not known which of them server ${server} may use`;

/** What a wait for an inventory runs on: its limit, the clock and the pause between asks (tests replace the last two). */
export type ProfileWait = { limitMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> };

/**
 * Why server `server`, shared `share`, may not use the `id` profile of `agent` (a profile not in what it was shared,
 * or any profile while `profiles` is not shared), else null. The inventory is what the server was told: the same
 * allowlisted report its heartbeat carries. Throws ProfileInventoryPendingError while the machine has not collected that
 * agent's inventory: a refusal there would be taken for a "no" that is only "not yet".
 */
export async function profileRefusal(server: string, share: readonly string[] | undefined, sources: ShareSources, agent: ProfileAgent, id: string): Promise<string | null> {
  if (!sharedCategories(share).has("profiles")) return `it names ${label(id)}, a profile of this machine, and profiles are not shared with server ${server} (cast server share ${server} profiles)`;
  const raw = (await sources.profiles())[agent];
  if (!isRecord(raw)) throw new ProfileInventoryPendingError(agent, server);
  if (shareProfiles(agent, raw)?.profiles.some((p) => p.id === id)) return null;
  return `it names ${label(id)}, which is not among the ${agent} profiles this machine shares with server ${server}`;
}

/**
 * profileRefusal for a caller that cannot come back later (a launch reading the profile off the conversation's row): asks
 * again while the inventory is not collected, and past the wait answers with a refusal that names the unreadable inventory.
 */
export async function profileRefusalWaiting(server: string, share: readonly string[] | undefined, sources: ShareSources, agent: ProfileAgent, id: string, wait: ProfileWait = {}): Promise<string | null> {
  const now = wait.now ?? Date.now;
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  for (;;) {
    try {
      return await profileRefusal(server, share, sources, agent, id);
    } catch (err) {
      if (!(err instanceof ProfileInventoryPendingError)) throw err;
      if (now() - started >= (wait.limitMs ?? PROFILE_WAIT_MS)) return `it names ${label(id)}, but ${inventoryUnreadable(server, agent)}`;
      await sleep(PROFILE_POLL_MS);
    }
  }
}

/** Why server `server` may not use a saved Claude account, whatever its name and whatever it shares: one answer for a name that exists and one that does not. */
export const accountRefusal = (server: string): string => `it names a saved account of this machine, and saved accounts are not shared with server ${server}`;

/** The profile a command's arguments name, per agent: any string counts as naming one. Null (the conversation has none) and absent name nothing. */
export function namedProfiles(args: string | undefined): Array<{ agent: ProfileAgent; id: string }> {
  const parsed = argsOf(args);
  return (Object.keys(PROFILE_ARGS) as ProfileAgent[]).flatMap((agent) => (typeof parsed[PROFILE_ARGS[agent]] === "string" ? [{ agent, id: parsed[PROFILE_ARGS[agent]] as string }] : []));
}

/** Whether a command's arguments name a saved Claude account (a non-empty string in one of ACCOUNT_ARGS: null and absent name none). */
export function namesAccount(cmd: { command: string; args?: string }): boolean {
  const parsed = argsOf(cmd.args);
  return (ACCOUNT_ARGS[cmd.command] ?? []).some((key) => typeof parsed[key] === "string" && parsed[key] !== "");
}

function argsOf(args: string | undefined): Record<string, unknown> {
  try {
    const parsed: unknown = args ? JSON.parse(args) : {};
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Why a lane command may not run for want of a shared profile, or null. A command that names no profile runs on the
 * machine's own login, as it always did: sharing is about which profiles a server may name, and the default login is
 * not one of them (and not a boundary either: a server that may start sessions can spend it, only `sync-only` stops
 * that). A saved account of this machine is refused for every extra server. (A resume that names none still asks the
 * conversation's server row; the launch checks that profile and pin the same way, boot.ts profileGate and accountGate.)
 * Throws ProfileInventoryPendingError when the answer waits on an inventory not collected yet.
 */
export async function commandProfileRefusal(server: string, share: readonly string[] | undefined, sources: ShareSources, cmd: { command: string; args?: string }): Promise<string | null> {
  if (namesAccount(cmd)) return `${cmd.command} is not run: ${accountRefusal(server)}`;
  if (!PROFILE_COMMANDS.has(cmd.command)) return null;
  for (const { agent, id } of namedProfiles(cmd.args)) {
    const why = await profileRefusal(server, share, sources, agent, id);
    if (why) return `${cmd.command} is not run: ${why}`;
  }
  return null;
}
