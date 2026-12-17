// Machine-local Claude provider profiles. A profile is an extra Claude config
// dir whose settings env has ANTHROPIC_BASE_URL. Only its derived id and the
// allowlisted model settings leave the machine. The endpoint, credentials and
// path are never copied into a report, a hash input, an error or a log line.

import crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE,
  MAX_CLAUDE_PROVIDER_PROFILES,
  isClaudeProviderModelId,
  isClaudeProviderModelName,
  isClaudeProviderProfileId,
  type ClaudeProviderModel,
  type ClaudeProviderModelAlias,
  type ClaudeProviderProfile,
  type DeviceClaudeProfileInventory,
} from "@codecast/shared/contracts/modelOptions";
import { claudeConfigDirsAsync, defaultClaudeConfigDir, rememberClaudeProfileDir } from "./claudeConfigDirs.js";

// Only a few small JSON files are read, so a new profile shows up in minutes.
const REFRESH_MS = 5 * 60 * 1000;
// The liveness floor: a server upgraded after it acked a report it ignored
// gets it within the hour. An unchanged resend writes nothing there.
const RESEND_MS = 60 * 60 * 1000;
const MAX_SETTINGS_BYTES = 1024 * 1024;

type SettingsRecord = Record<string, unknown>;

const ALIAS_SETTINGS: { key: string; nameKey: string; alias: ClaudeProviderModelAlias }[] = [
  { key: "ANTHROPIC_MODEL", nameKey: "ANTHROPIC_MODEL_NAME", alias: "default" },
  { key: "ANTHROPIC_DEFAULT_OPUS_MODEL", nameKey: "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME", alias: "opus" },
  { key: "ANTHROPIC_DEFAULT_SONNET_MODEL", nameKey: "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME", alias: "sonnet" },
  { key: "ANTHROPIC_DEFAULT_HAIKU_MODEL", nameKey: "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME", alias: "haiku" },
];

function record(value: unknown): SettingsRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as SettingsRecord : null;
}

function cleanString(value: unknown, valid: (value: string) => boolean): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.trim();
  return valid(clean) ? clean : undefined;
}

async function readProfile(dir: string): Promise<ClaudeProviderProfile | null> {
  const id = path.basename(dir).replace(/^\./, "");
  if (!isClaudeProviderProfileId(id)) return null;
  let settings: SettingsRecord;
  try {
    const file = path.join(dir, "settings.json");
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return null;
    const parsed = record(JSON.parse(await fs.promises.readFile(file, "utf8")));
    if (!parsed) return null;
    settings = parsed;
  } catch {
    return null;
  }
  const env = record(settings.env);
  // Presence is the profile marker. Do not inspect or copy this key's value.
  if (!env || !Object.prototype.hasOwnProperty.call(env, "ANTHROPIC_BASE_URL")) return null;

  const models = new Map<string, ClaudeProviderModel>();
  const add = (rawId: unknown, rawName?: unknown, alias?: ClaudeProviderModelAlias): void => {
    const id = cleanString(rawId, isClaudeProviderModelId);
    if (!id) return;
    const name = cleanString(rawName, isClaudeProviderModelName);
    let model = models.get(id);
    if (!model) {
      if (models.size >= MAX_CLAUDE_PROVIDER_MODELS_PER_PROFILE) return;
      model = { id, aliases: [] };
      models.set(id, model);
    }
    if (name && !model.name) model.name = name;
    if (alias && !model.aliases.includes(alias)) model.aliases.push(alias);
  };

  for (const setting of ALIAS_SETTINGS) {
    add(env[setting.key], env[setting.nameKey], setting.alias);
  }
  // Claude Code 2.1.346 types options as { model, label?, description?,
  // behavesAs? }[]. Only model and label are reportable display metadata.
  const picker = record(settings.modelPicker);
  const options = Array.isArray(picker?.options) ? picker.options : [];
  for (const option of options) {
    const row = record(option);
    if (row) add(row.model, row.label);
  }
  return { id, models: [...models.values()] };
}

/** Where a dir really is, so a symlink to the default dir is still the default. */
async function realDir(dir: string): Promise<string> {
  try {
    return await fs.promises.realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Every provider profile found through the existing config-dir discovery, each
 *  with its dir. The dir is for launching on this machine and is never reported. */
export async function collectClaudeProviderProfileDirs(home?: string, opts?: { fresh?: boolean }): Promise<{ profile: ClaudeProviderProfile; dir: string }[]> {
  const defaultDir = await realDir(defaultClaudeConfigDir(home));
  const found: { profile: ClaudeProviderProfile; dir: string }[] = [];
  const seen = new Set<string>();
  // An id is a basename, so two dirs can share one (CLAUDE_CONFIG_DIR outside
  // $HOME): the first in sorted path order wins.
  for (const dir of await claudeConfigDirsAsync(home, opts)) {
    if ((await realDir(dir)) === defaultDir) continue;
    const profile = await readProfile(dir);
    if (!profile || seen.has(profile.id)) continue;
    seen.add(profile.id);
    found.push({ profile, dir });
    rememberClaudeProfileDir(dir, profile.id);
    if (found.length >= MAX_CLAUDE_PROVIDER_PROFILES) break;
  }
  return found;
}

export async function collectClaudeProviderProfiles(home?: string): Promise<ClaudeProviderProfile[]> {
  return (await collectClaudeProviderProfileDirs(home)).map((p) => p.profile);
}

export function hashClaudeProviderProfiles(profiles: ClaudeProviderProfile[]): string {
  return crypto.createHash("sha1").update(JSON.stringify(profiles)).digest("hex").slice(0, 16);
}

/** An empty report is meaningful: it clears profiles removed since the last beat. */
export async function collectClaudeProfileInventory(home?: string): Promise<DeviceClaudeProfileInventory> {
  const profiles = await collectClaudeProviderProfiles(home);
  // can_launch: this daemon starts sessions under these profiles (claudeProfileLaunch.ts).
  // live_profile: it reads the session's profile from the server at every launch.
  return { hash: hashClaudeProviderProfiles(profiles), collected_at: Date.now(), profiles, can_launch: true, live_profile: true };
}

let cached: DeviceClaudeProfileInventory | null = null;
let lastCollectedAt = 0;
let lastSentHash: string | null = null;
let lastSentAt = 0;
let inFlight: Promise<void> | null = null;

/** Recollect in the background when the cache is stale. A result rides the next
 *  heartbeat. The returned promise never rejects; only tests wait for it. */
export function ensureClaudeProfileInventoryFresh(): Promise<void> {
  if (inFlight) return inFlight;
  if (Date.now() - lastCollectedAt < REFRESH_MS) return Promise.resolve();
  inFlight = collectClaudeProfileInventory()
    .then((inventory) => {
      cached = inventory;
    })
    // A local read failure retries after the normal refresh interval.
    .catch(() => {})
    .finally(() => {
      lastCollectedAt = Date.now();
      inFlight = null;
    });
  return inFlight;
}

/** The report to attach to this beat: a changed one, or the last one again
 *  once the server has not been sent it for RESEND_MS. */
export function pendingClaudeProfileInventoryPayload(): DeviceClaudeProfileInventory | undefined {
  if (!cached) return undefined;
  return cached.hash !== lastSentHash || Date.now() - lastSentAt >= RESEND_MS ? cached : undefined;
}

export function markClaudeProfileInventorySent(hash: string): void {
  lastSentHash = hash;
  lastSentAt = Date.now();
}

/** Tests only: forget both the collected report and its delivery marker. */
export function resetClaudeProfileInventoryForTests(): void {
  cached = null;
  lastCollectedAt = 0;
  lastSentHash = null;
  lastSentAt = 0;
  inFlight = null;
}
