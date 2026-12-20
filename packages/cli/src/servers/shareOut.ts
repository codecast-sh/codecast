// What an extra server is told of this machine's account and machine level data, field by field.
//
// Every category here is an allowlist: the output is rebuilt from the keys named below, so a field a collector
// adds later reaches no server until it is written into this file and into docs/architecture/multi-server.md
// ("Sharing"). Nothing is "whatever the default server gets". The values are the collectors' own (the same
// inventories the default server's heartbeat carries), read after the daemon has collected them.
//
//   models        clients{ <client>: [model id] }
//   profiles      per agent: profiles[{ id, models[{ id, name? }] }], can_launch, live_profile
//   capabilities  user-scope items[{ kind, name, slug?, description?, scope, enabled, installed?, client? }]
//   settings      hooks_enabled, subagents_per_machine
//   resources     the machine sample and its processes (resourceOut), minus the folder a process's data lives in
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

/** Model ids per client, and nothing else: an id passes the same rule a profile's model does (no URL, no ARN, no dot segment), so no path or address rides along. */
export function shareModels(raw: unknown): { hash: string; collected_at: number; clients: Record<string, string[]> } | undefined {
  if (!isRecord(raw) || !isRecord(raw.clients)) return undefined;
  const clients: Record<string, string[]> = {};
  for (const [client, ids] of Object.entries(raw.clients)) {
    if (!CLIENT_ID.test(client) || !Array.isArray(ids)) continue;
    const kept = [...new Set(ids.filter((id): id is string => typeof id === "string" && isClaudeProviderModelId(id)))].slice(0, MAX_MODELS_PER_CLIENT);
    if (kept.length > 0) clients[client] = kept;
  }
  if (Object.keys(clients).length === 0) return undefined;
  return { hash: hashOf(clients), collected_at: at(raw.collected_at), clients };
}

// ---------------------------------------------------------------- profiles

export type ProfileAgent = "claude" | "codex" | "opencode";

const RULES: Record<ProfileAgent, ProfileInventoryRules> = {
  claude: { maxProfiles: MAX_CLAUDE_PROVIDER_PROFILES, maxModels: MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE, isId: isClaudeProviderProfileId, isModelId: isClaudeProviderModelId, isModelName: isClaudeProviderModelName },
  codex: { maxProfiles: MAX_CODEX_PROFILES, maxModels: MAX_CODEX_MODELS_PER_PROFILE, isId: isCodexProfileId, isModelId: isCodexModelId, isModelName: isCodexModelName },
  opencode: { maxProfiles: MAX_OPENCODE_PROFILES, maxModels: MAX_OPENCODE_MODELS_PER_PROFILE, maxModelsTotal: MAX_OPENCODE_MODELS_TOTAL, isId: isOpencodeProfileId, isModelId: isOpencodeModelId, isModelName: isOpencodeModelName },
};

export type SharedProfiles = { hash: string; collected_at: number; profiles: Array<{ id: string; models: Array<{ id: string; name?: string }> }>; can_launch?: true; live_profile?: true };

/**
 * One agent's profile inventory as a server shared `profiles` sees it: each profile's id (its display label) and its models'
 * ids and labels, and whether this machine can launch under them. The report is rebuilt from those keys with the rules the
 * server applies itself, so a model alias, an account, a config dir, a path or a key a collector holds never leaves.
 */
export function shareProfiles(agent: ProfileAgent, raw: unknown): SharedProfiles | undefined {
  const norm = normalizeProfileInventory(raw, RULES[agent]);
  if (!norm) return undefined;
  const profiles = norm.profiles.map((p) => ({ id: p.id, models: p.models.map((m) => ({ id: m.id, ...(m.name ? { name: m.name } : {}) })) }));
  return { hash: hashOf(profiles), collected_at: norm.collected_at, profiles, ...(norm.can_launch ? { can_launch: true as const } : {}), ...(norm.live_profile ? { live_profile: true as const } : {}) };
}

// ---------------------------------------------------------------- capabilities

const MAX_CAPABILITIES = 1500;
const IDENTITY = /^[A-Za-z0-9][A-Za-z0-9 ._:@+()-]{0,199}$/;
const SLUG = /^[a-z0-9][a-z0-9._/-]{0,119}$/;
const KIND = /^[a-z][a-z0-9_-]{0,39}$/;
const CLIENT = /^[a-z][a-z0-9_-]{0,39}$/;
const MAX_DESCRIPTION = 400;
const UNSAFE_TEXT = /\/\/|\x00|^arn:/i;

export type SharedCapabilities = { hash: string; collected_at: number; items: Array<Record<string, unknown>>; marketplaces: [] };

/**
 * The home-scope capability items as a server shared `capabilities` sees them: what an app needs to offer the choice (kind,
 * name, slug, description, scope, whether it is on, installed, which client it belongs to). Not the file that defines it
 * (`source`), not `meta` (a plugin's marketplace, an MCP server's command or address), not a skill's body, not the
 * marketplaces. An item that is not user scope is left out (the collector reads the home directory alone; this keeps it so).
 */
export function shareCapabilities(raw: unknown): SharedCapabilities | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const items: Array<Record<string, unknown>> = [];
  for (const row of raw.items) {
    if (items.length >= MAX_CAPABILITIES) break;
    if (!isRecord(row) || row.scope !== "user") continue;
    const { kind, name } = row;
    if (typeof kind !== "string" || !KIND.test(kind) || typeof name !== "string" || !IDENTITY.test(name) || UNSAFE_TEXT.test(name)) continue;
    const slug = typeof row.slug === "string" && SLUG.test(row.slug) && !UNSAFE_TEXT.test(row.slug) ? row.slug : undefined;
    const description = typeof row.description === "string" && !UNSAFE_TEXT.test(row.description) ? row.description.trim().slice(0, MAX_DESCRIPTION) : undefined;
    const client = typeof row.client === "string" && CLIENT.test(row.client) ? row.client : undefined;
    items.push({ kind, name, ...(slug ? { slug } : {}), ...(description ? { description } : {}), scope: "user", enabled: row.enabled !== false, ...(typeof row.installed === "boolean" ? { installed: row.installed } : {}), ...(client ? { client } : {}) });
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

/**
 * The resource report as a server shared `resources` sees it: what routedSync already narrows to the server's own
 * sessions, with one field less. A process's `localData.root` names the folder its big files live in, so it goes out
 * empty (the report's shape asks for it): the sizes stay, the place stays on this machine.
 */
export function shareResources(snapshot: MachineResourceSnapshot): MachineResourceSnapshot {
  if (!snapshot.processes.some((p) => p.localData)) return snapshot;
  return { ...snapshot, processes: snapshot.processes.map((p) => (p.localData ? { ...p, localData: { bytes: p.localData.bytes, files: p.localData.files, root: "" } } : p)) };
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

/**
 * The fields of a lane's heartbeat for the categories its server is shared right now, each only when it changed
 * since this lane last sent it (or the hourly floor is due). `commit` records what was sent once the server took the beat.
 * A category that is not shared is absent, and forgotten, so no restart is needed to stop it or to start it again.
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
  for (const [category, names] of Object.entries(WIRE_FIELDS)) if (!on.has(category as ShareCategory)) for (const n of names) sent.delete(n);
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

const label = (id: string): string => (isClaudeProviderProfileId(id) || isCodexProfileId(id) ? `"${id}"` : "a profile");

/**
 * Why server `server`, shared `share`, may not use the `id` profile of `agent` (a profile not in what it was shared,
 * or any profile while `profiles` is not shared), else null. The inventory is what the server was told: the same
 * allowlisted report its heartbeat carries.
 */
export async function profileRefusal(server: string, share: readonly string[] | undefined, sources: ShareSources, agent: ProfileAgent, id: string): Promise<string | null> {
  if (!sharedCategories(share).has("profiles")) return `it names ${label(id)}, a profile of this machine, and profiles are not shared with server ${server} (cast server share ${server} profiles)`;
  const shared = shareProfiles(agent, (await sources.profiles())[agent]);
  if (shared?.profiles.some((p) => p.id === id)) return null;
  return `it names ${label(id)}, which is not among the ${agent} profiles this machine shares with server ${server}`;
}

/** The profile a command's arguments name, per agent: any string counts as naming one. Null (the conversation has none) and absent name nothing. */
export function namedProfiles(args: string | undefined): Array<{ agent: ProfileAgent; id: string }> {
  let parsed: unknown;
  try { parsed = args ? JSON.parse(args) : {}; } catch { return []; }
  if (!isRecord(parsed)) return [];
  return (Object.keys(PROFILE_ARGS) as ProfileAgent[]).flatMap((agent) => (typeof parsed[PROFILE_ARGS[agent]] === "string" ? [{ agent, id: parsed[PROFILE_ARGS[agent]] as string }] : []));
}

/**
 * Why a lane command may not run for want of a shared profile, or null. A command that names no profile runs on the
 * machine's own login, as it always did: sharing is about which profiles a server may name, and the default login is
 * not one of them. (A resume that names none still asks the conversation's server row; the launch checks that
 * profile the same way, boot.ts profileGate.)
 */
export async function commandProfileRefusal(server: string, share: readonly string[] | undefined, sources: ShareSources, cmd: { command: string; args?: string }): Promise<string | null> {
  if (!PROFILE_COMMANDS.has(cmd.command)) return null;
  for (const { agent, id } of namedProfiles(cmd.args)) {
    const why = await profileRefusal(server, share, sources, agent, id);
    if (why) return `${cmd.command} is not run: ${why}`;
  }
  return null;
}
