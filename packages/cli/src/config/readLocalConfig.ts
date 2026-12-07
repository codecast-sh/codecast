// Plain read of ~/.codecast/config.json (CODECAST_DIR-aware), no decryption:
// the reader for laptop-side code that needs user_id and the cloud_mirror_*
// keys without pulling index.ts's config pair into its import graph.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./types.js";
import { defaultConfigDir } from "./configDir.js";
import { readConfigFile, sharedConfigFile } from "./sharedConfig.js";
import { applyManagedPolicy } from "./managedPolicy.js";

/** The config with managed policy laid over it, or null when absent/unparseable. */
export function readLocalConfig(): Config | null {
  const config = readConfigFile(sharedConfigFile(defaultConfigDir()));
  return config && applyManagedPolicy(config);
}

/**
 * Add home-relative paths to `cloud_mirror_exclude`, written back as stored
 * (the auth token stays however it was encrypted). The one writer behind
 * "leave these out of the cloud context"; the value stays a comma list the
 * human can read and edit with `cast config cloud_mirror_exclude`.
 */
export function addCloudMirrorExcludes(paths: string[]): string {
  const file = sharedConfigFile(defaultConfigDir());
  const config = readConfigFile(file) ?? {};
  const current = (config.cloud_mirror_exclude ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const next = [...new Set([...current, ...paths.map((p) => p.trim()).filter(Boolean)])].join(",");
  if (next !== (config.cloud_mirror_exclude ?? "")) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...config, cloud_mirror_exclude: next }, null, 2), { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  }
  return next;
}

/** The web app's origin when config names none (CODE_CHAT_SYNC_WEB_URL points a dev CLI elsewhere). */
export const DEFAULT_WEB_URL = process.env.CODE_CHAT_SYNC_WEB_URL || "https://codecast.sh";

/** The web app's origin for links this CLI prints or opens: config's web_url, else the default. */
export function webBaseUrl(): string {
  return readLocalConfig()?.web_url || DEFAULT_WEB_URL;
}

/** The address of a codecast settings page (`settingsUrl("team#machines")`), printed beside every "Settings → …" hint so a person can open it. */
export function settingsUrl(section: string): string {
  return `${webBaseUrl()}/settings/${section}`;
}
