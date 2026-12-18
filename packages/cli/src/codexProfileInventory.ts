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
import { codexHome } from "./codexUsage.js";
import { createInventoryReporter } from "./profileInventoryReporter.js";

const MAX_CONFIG_BYTES = 256 * 1024;
// A top-level `model = "id"` line, read before the first table header.
const TOP_LEVEL_MODEL_RE = /^\s*model\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)')\s*(?:#.*)?$/;

/** The model a home's config.toml pins at its top level, if it is a safe id. */
async function configModel(home: string): Promise<string | undefined> {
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
    const found = TOP_LEVEL_MODEL_RE.exec(line.replace(/\r$/, ""));
    if (!found) continue;
    const id = (found[1] ?? found[2] ?? "").trim();
    return isCodexModelId(id) ? id : undefined;
  }
  return undefined;
}

/** Where a saved profile's Codex runs on this machine: the machine's own home
 *  when the profile is the account signed in there (one grant, never a copy of
 *  it), else the profile's snapshot dir. */
export function codexProfileHome(name: string): string {
  return activeCodexProfileName() === name ? codexHome() : profileDir(name);
}

/** Every saved Codex profile with the home it launches under. The home is for
 *  launching on this machine and is never reported. A profile whose snapshot
 *  holds no login is not launchable and is left out. */
export async function collectCodexProfileHomes(): Promise<{ profile: CodexProfile; home: string }[]> {
  const found: { profile: CodexProfile; home: string }[] = [];
  let names: string[];
  try {
    names = Object.keys(readProfileIndex().profiles).sort();
  } catch {
    return found;
  }
  for (const name of names) {
    if (found.length >= MAX_CODEX_PROFILES) break;
    if (!isCodexProfileId(name)) continue;
    const home = codexProfileHome(name);
    if (!fs.existsSync(path.join(home, "auth.json"))) continue;
    const model = await configModel(home);
    found.push({ profile: { id: name, models: model ? [{ id: model }] : [] }, home });
  }
  return found;
}

export function hashCodexProfiles(profiles: CodexProfile[]): string {
  return crypto.createHash("sha1").update(JSON.stringify(profiles)).digest("hex").slice(0, 16);
}

/** An empty report is meaningful: it clears profiles removed since the last beat. */
export async function collectCodexProfileInventory(): Promise<DeviceCodexProfileInventory> {
  const profiles = (await collectCodexProfileHomes()).map((p) => p.profile);
  // can_launch: this daemon starts sessions under these profiles (codexProfileLaunch.ts).
  // live_profile: it reads the session's profile from the server at every launch.
  return { hash: hashCodexProfiles(profiles), collected_at: Date.now(), profiles, can_launch: true, live_profile: true };
}

const reporter = createInventoryReporter(collectCodexProfileInventory);

export const ensureCodexProfileInventoryFresh = (): Promise<void> => reporter.ensureFresh();
export const pendingCodexProfileInventoryPayload = (): DeviceCodexProfileInventory | undefined => reporter.pending();
export const markCodexProfileInventorySent = (hash: string): void => reporter.markSent(hash);
export const resetCodexProfileInventoryForTests = (): void => reporter.reset();
