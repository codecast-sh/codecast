// Machine-local Codex profiles: the saved Codex accounts of codexAccounts.ts,
// each launchable under its own CODEX_HOME. Only a profile's id and the model
// its config names leave the machine. The login, the home path and the rest of
// its config are never copied into a report, a hash input, an error or a log line.

import crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  MAX_CODEX_PROFILES,
  isCodexModelId,
  isCodexProfileId,
  type CodexProfile,
  type DeviceCodexProfileInventory,
} from "@codecast/shared/contracts/codexProfile";
import { activeCodexProfileName, profileDir, readProfileIndex } from "./codexAccounts.js";
import { deriveProfileName, isLegacyDerivedName } from "./ccAccounts.js";
import { codexHome } from "./codexUsage.js";
import { createInventoryReporter, type ProfileHomeKind } from "./profileShared.js";

const MAX_CONFIG_BYTES = 256 * 1024;
// A top-level `key = "value"` line, read before the first table header.
const TOP_LEVEL_STRING_RE = /^\s*([A-Za-z0-9_-]+)\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*(?:#.*)?$/;

/** The string a home's config.toml sets for `key` at its top level. */
export async function codexConfigValue(home: string, key: string): Promise<string | undefined> {
  let text: string;
  try {
    const file = path.join(home, "config.toml");
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return undefined;
    text = await fs.promises.readFile(file, "utf8");
  } catch {
    return undefined;
  }
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) break;
    const found = TOP_LEVEL_STRING_RE.exec(line.replace(/\r$/, ""));
    if (found?.[1] === key) return (found[2] ?? found[3] ?? "").trim() || undefined;
  }
  return undefined;
}

/** The model a home's config.toml pins at its top level, if it is a safe id. */
async function configModel(home: string): Promise<string | undefined> {
  const id = await codexConfigValue(home, "model");
  return id && isCodexModelId(id) ? id : undefined;
}

/** Which home a saved profile's Codex runs in on this machine: the machine's
 *  own when the profile is the account signed in there (one grant, never a
 *  copy of it), else the profile's snapshot dir. */
export function codexProfileHomeKind(name: string): ProfileHomeKind {
  return activeCodexProfileName() === name ? "machine" : "profile";
}

/** The home of a profile's threads of one kind. The machine's own home is
 *  resolved as the machine's own app-server runs (machineCodexHome(): CODECAST_CODEX_HOME,
 *  else CODEX_HOME, else ~/.codex), the same home whose login decides which
 *  profile is "active" here. */
export function codexHomeOfKind(name: string, kind: ProfileHomeKind): string {
  return kind === "machine" ? codexHome() : profileDir(name);
}

/** Where a saved profile's Codex runs on this machine right now. */
export function codexProfileHome(name: string): string {
  return codexHomeOfKind(name, codexProfileHomeKind(name));
}

export type CodexProfileHome = { profile: CodexProfile; home: string; kind: ProfileHomeKind };

/** Every saved Codex profile with the home it launches under. The home is for
 *  launching on this machine and is never reported. A profile whose snapshot
 *  holds no login is not launchable and is left out. Throws when the profile
 *  index cannot be read: that is not "no profiles", and whoever stops a server
 *  for a missing profile must not take it for that. */
export async function collectCodexProfileHomes(): Promise<CodexProfileHome[]> {
  const found: CodexProfileHome[] = [];
  const names = Object.keys(readProfileIndex().profiles).sort();
  for (const name of names) {
    if (found.length >= MAX_CODEX_PROFILES) break;
    if (!isCodexProfileId(name)) continue;
    const kind = codexProfileHomeKind(name);
    const home = codexHomeOfKind(name, kind);
    if (!fs.existsSync(path.join(home, "auth.json"))) continue;
    const model = await configModel(home);
    found.push({ profile: { id: name, models: model ? [{ id: model }] : [] }, home, kind });
  }
  return found;
}

/** Whether `name` is a name `codex login` would auto-save for `email` (the local part, else the domain's first label, each with a -N suffix when taken). */
function derivedFromEmail(name: string, email: string | undefined): boolean {
  if (!email?.includes("@")) return false;
  const taken: string[] = [];
  for (let i = 0; i < MAX_CODEX_PROFILES + 2; i++) {
    const next = deriveProfileName(email, taken);
    if (next === name) return true;
    taken.push(next);
  }
  return false;
}

/** The saved profiles whose name was derived from their own account's email (autoSaveActiveCodexProfile): the name carries part of an address. Reads the index's `email` and `auto_named` fields only. A profile that auto-save named carries `auto_named` equal to its name, which holds after the account's email changes and stops matching once a person renames it, and an older one without it is told by its derivation. A name the old rule derived (the email domain's org part, with a -N suffix) counts too, since the startup rename to the current rule (migrateLegacyCodexProfileNames) leaves some of those names as they were. */
export function codexAutoNamedIds(): string[] {
  return Object.entries(readProfileIndex().profiles).filter(([name, meta]) => meta.auto_named === name || derivedFromEmail(name, meta.email) || isLegacyDerivedName(name, meta.email)).map(([name]) => name);
}

/**
 * An inventory as an extra server's lane reads it: a copy marked with the ids named after an email (`autoNamed`, which
 * shareProfiles leaves out), so the report the default server gets is untouched. Undefined when the index cannot be read,
 * since what to leave out is then unknown and the inventory counts as not collected.
 */
export function markAutoNamed<T extends object>(inventory: T | undefined): (T & { autoNamed: string[] }) | undefined {
  if (!inventory) return undefined;
  try {
    return { ...inventory, autoNamed: codexAutoNamedIds() };
  } catch {
    return undefined;
  }
}

export function hashCodexProfiles(profiles: CodexProfile[]): string {
  return crypto.createHash("sha1").update(JSON.stringify(profiles)).digest("hex").slice(0, 16);
}

const homeListeners = new Set<(homes: CodexProfileHome[]) => void>();

/** Called with the homes found at every collection, for whoever runs a server
 *  per home. Returns the way to stop listening. */
export function onCodexProfileHomes(listener: (homes: CodexProfileHome[]) => void): () => void {
  homeListeners.add(listener);
  return () => { homeListeners.delete(listener); };
}

/** An empty report is meaningful: it clears profiles removed since the last beat. */
export async function collectCodexProfileInventory(): Promise<DeviceCodexProfileInventory> {
  // An unreadable index reports no profiles, as it always did, but is not told to the listeners as such.
  const homes = await collectCodexProfileHomes().then((found) => {
    for (const listener of homeListeners) {
      try { listener(found); } catch {}
    }
    return found;
  }, () => []);
  const profiles = homes.map((p) => p.profile);
  // can_launch: this daemon starts sessions under these profiles (codexProfileLaunch.ts).
  // live_profile: it reads the session's profile from the server at a launch, except where this machine's thread
  // record holds a profile (the thread lives in that home) or holds none and the memo agrees (start_session records the command's profile, so a change reaches the memo).
  return { hash: hashCodexProfiles(profiles), collected_at: Date.now(), profiles, can_launch: true, live_profile: true };
}

const reporter = createInventoryReporter(collectCodexProfileInventory);

export const ensureCodexProfileInventoryFresh = (): Promise<void> => reporter.ensureFresh();
export const pendingCodexProfileInventoryPayload = (): DeviceCodexProfileInventory | undefined => reporter.pending();
export const currentCodexProfileInventory = (): DeviceCodexProfileInventory | undefined => reporter.current();
export const markCodexProfileInventorySent = (hash: string): void => reporter.markSent(hash);
export const resetCodexProfileInventoryForTests = (): void => reporter.reset();
