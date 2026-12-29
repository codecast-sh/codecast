// Machine-local OpenCode profiles: the isolated OpenCode setups codecast keeps
// under <codecast config dir>/opencode-profiles/<id>/, each with its own data
// and config dirs. Only a profile's id and the model ids its config names leave
// the machine. The home path, the config text, base URLs, keys and any {env:} or
// {file:} reference are never copied into a report, a hash input, an error or a
// log line. Nothing here starts a process: the model lists `opencode models` prints
// are gathered by opencodeProfileModels.ts and read back here.

import crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  MAX_OPENCODE_MODELS_PER_PROFILE,
  MAX_OPENCODE_MODELS_TOTAL,
  MAX_OPENCODE_PROFILES,
  isOpencodeModelId,
  isOpencodeProfileId,
  type DeviceOpencodeProfileInventory,
  type OpencodeProfile,
} from "@codecast/shared/contracts/opencodeProfile";
import { opencodeProfilesRoot } from "./opencodeProfileEnv.js";
import { opencodeProfileRunModels } from "./opencodeProfileModels.js";
import { createInventoryReporter } from "./profileShared.js";
import { wholeHostHeld } from "./workspace/treePolicy.js";

const MAX_CONFIG_BYTES = 256 * 1024;
const CONFIG_FILES = ["opencode.json", "opencode.jsonc"];

/** JSON from JSONC text: comments and trailing commas removed, strings left whole. */
export function parseJsonc(text: string): unknown {
  let bare = "";
  let comma = -1; // where the last comma outside a string sits in `bare`, while only blanks follow it
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      bare += text.slice(i, end + 1);
      i = end;
      comma = -1;
    } else if (ch === "/" && text[i + 1] === "/") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      if ((ch === "}" || ch === "]") && comma >= 0) bare = bare.slice(0, comma) + bare.slice(comma + 1);
      if (ch === ",") comma = bare.length;
      else if (!/\s/.test(ch)) comma = -1;
      bare += ch;
    }
  }
  return JSON.parse(bare);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** The model ids a profile's config names: `model`, `small_model` and the keys
 *  of `provider.<id>.models` as `<id>/<key>`. A file that is missing, too big,
 *  unreadable or not valid JSON(C) names none. */
async function configModels(profileDir: string): Promise<string[]> {
  const dir = path.join(profileDir, "config", "opencode");
  let config: unknown;
  for (const name of CONFIG_FILES) {
    try {
      const file = path.join(dir, name);
      const stat = await fs.promises.stat(file);
      if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return [];
      config = parseJsonc(await fs.promises.readFile(file, "utf8"));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return [];
    }
  }
  if (!isRecord(config)) return [];
  const ids = new Set<string>();
  const add = (id: unknown): void => {
    if (ids.size < MAX_OPENCODE_MODELS_PER_PROFILE && typeof id === "string" && isOpencodeModelId(id)) ids.add(id);
  };
  add(config.model);
  add(config.small_model);
  if (isRecord(config.provider)) {
    for (const [providerId, provider] of Object.entries(config.provider)) {
      if (!isRecord(provider) || !isRecord(provider.models)) continue;
      for (const key of Object.keys(provider.models)) if (key) add(`${providerId}/${key}`);
    }
  }
  return [...ids];
}

/** The profiles on this machine: a real directory under the profiles root, with a valid id and a data/opencode dir. */
export async function collectOpencodeProfiles(): Promise<OpencodeProfile[]> {
  const root = opencodeProfilesRoot();
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const ids = entries.filter((e) => e.isDirectory() && isOpencodeProfileId(e.name)).map((e) => e.name).sort();
  const profiles: OpencodeProfile[] = [];
  let modelTotal = 0; // the report's cap across profiles, which the server applies the same way
  for (const id of ids) {
    if (profiles.length >= MAX_OPENCODE_PROFILES) break;
    const dir = path.join(root, id);
    try {
      if (!(await fs.promises.lstat(path.join(dir, "data", "opencode"))).isDirectory()) continue;
    } catch {
      continue;
    }
    // The list `opencode models` printed under the profile once it has run, the config's models until then.
    const models = opencodeProfileRunModels(id) ?? (await configModels(dir));
    profiles.push({ id, models: models.slice(0, Math.max(0, MAX_OPENCODE_MODELS_TOTAL - modelTotal)).map((model) => ({ id: model })) });
    modelTotal += profiles[profiles.length - 1].models.length;
  }
  return profiles;
}

/** What a beat carries. `models_short` names the profiles that list only what their config names, because the machine is
 *  held and this daemon has not run `opencode models` since it started: the server keeps the models it knew of those. */
export type OpencodeProfileReport = DeviceOpencodeProfileInventory & { models_short?: string[] };

export function hashOpencodeProfiles(profiles: OpencodeProfile[]): string {
  return crypto.createHash("sha1").update(JSON.stringify(profiles)).digest("hex").slice(0, 16);
}

// Whether profile stores are being watched: false on a machine that never had a profile, which then loads nothing.
let watchingStores = false;

/** Tell the daemon's per-profile store watchers which profiles exist (opencodeProfileStores.ts, loaded only now). */
async function tellProfileStores(ids: string[]): Promise<void> {
  if (ids.length === 0 && !watchingStores) return;
  watchingStores = ids.length > 0;
  try {
    // Remembered for a host that is set after this collection (setOpencodeStoreHost starts them then).
    (await import("./opencodeStorage.js")).rememberOpencodeProfileIds(ids);
    (await import("./opencodeProfileStores.js")).reconcileOpencodeProfileStores(ids);
  } catch {
    // A watcher that cannot start is logged by id there; it never fails the report.
  }
}

/** An empty report is meaningful: it clears profiles removed since the last beat. */
export async function collectOpencodeProfileInventory(): Promise<OpencodeProfileReport> {
  const profiles = await collectOpencodeProfiles();
  await tellProfileStores(profiles.map((p) => p.id));
  const unasked = profiles.map((p) => p.id).filter((id) => !opencodeProfileRunModels(id));
  const short = unasked.length && wholeHostHeld() ? unasked : [];
  // can_launch: this daemon starts sessions under these profiles (opencodeProfileLaunch.ts).
  // live_profile: it reads the session's profile from the server at a launch and honors the one a resume carries.
  // The hash differs while lists are short, so the full ones are sent once the hold is over even when they read the same.
  return {
    hash: hashOpencodeProfiles(profiles) + (short.length ? `-short-${short.join(",")}` : ""),
    collected_at: Date.now(), profiles, can_launch: true, live_profile: true, ...(short.length ? { models_short: short } : {}),
  };
}

/** Starts a model refresh in the background for these profiles (opencodeProfileModels.ts, loaded only when there are
 *  some). A list that changed rides the report after the next collection. Swapped by tests, which must not run OpenCode. */
let refreshModels = (ids: string[]): void => {
  if (ids.length > 0) void import("./opencodeProfileModels.js").then((m) => m.refreshOpencodeProfileModels(ids)).catch(() => {});
};
export const setOpencodeModelsRefresherForTests = (fn: (ids: string[]) => void): void => { refreshModels = fn; };

const reporter = createInventoryReporter(async () => {
  const inventory = await collectOpencodeProfileInventory();
  refreshModels(inventory.profiles.map((p) => p.id));
  return inventory;
});
// How many profiles the server was last sent, so a machine with none is told once and not again every hour.
let sentProfileCount: number | null = null;

export const ensureOpencodeProfileInventoryFresh = (): Promise<void> => reporter.ensureFresh();
export const pendingOpencodeProfileInventoryPayload = (): OpencodeProfileReport | undefined => {
  const pending = reporter.pending();
  return pending && pending.profiles.length === 0 && sentProfileCount === 0 ? undefined : pending;
};
export const currentOpencodeProfileInventory = (): OpencodeProfileReport | undefined => reporter.current();
export const markOpencodeProfileInventorySent = (sent: DeviceOpencodeProfileInventory): void => {
  sentProfileCount = sent.profiles.length;
  reporter.markSent(sent.hash);
};
export const resetOpencodeProfileInventoryForTests = (): void => {
  reporter.reset();
  watchingStores = false;
  sentProfileCount = null;
};

/** One heartbeat's share of the report: refresh in the background, take what is
 *  pending, and mark it sent once the beat is accepted. */
export function opencodeProfileBeat(): { payload: OpencodeProfileReport | undefined; markSent(): void } {
  void ensureOpencodeProfileInventoryFresh();
  const payload = pendingOpencodeProfileInventoryPayload();
  return { payload, markSent: () => { if (payload) markOpencodeProfileInventorySent(payload); } };
}
