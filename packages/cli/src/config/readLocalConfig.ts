// Plain read of ~/.codecast/config.json (CODECAST_DIR-aware), no decryption:
// the reader for laptop-side code that needs user_id and the cloud_mirror_*
// keys without pulling index.ts's config pair into its import graph.

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "./types.js";
import { defaultConfigDir } from "./configDir.js";
import { readConfigFile, sharedConfigFile } from "./sharedConfig.js";
import { applyManagedPolicy, serverOverlay } from "./managedPolicy.js";

/** The config with managed policy laid over it, or null when absent/unparseable. */
export function readLocalConfig(): Config | null {
  const config = readConfigFile(sharedConfigFile(defaultConfigDir()));
  return config ? serverOverlay.apply(applyManagedPolicy(config)) : serverOverlay.only();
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

/** Turn this machine's pull request polling on or off (`cast pr shepherd polling`), written back as stored. */
export function setShepherdPolling(on: boolean): void {
  const file = sharedConfigFile(defaultConfigDir());
  const config = readConfigFile(file) ?? {};
  if ((config.shepherd_polling === true) === on) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...config, shepherd_polling: on }, null, 2), { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

const CODECAST_WEB_URL = "https://codecast.sh";
const CODECAST_CONVEX_URL = "https://convex.codecast.sh";

/** The deployment commands talk to when config names none. */
export const DEFAULT_CONVEX_URL = process.env.CONVEX_URL || CODECAST_CONVEX_URL;

/** The web app's origin when config names none (CODE_CHAT_SYNC_WEB_URL points a dev CLI elsewhere). */
export const DEFAULT_WEB_URL = process.env.CODE_CHAT_SYNC_WEB_URL || CODECAST_WEB_URL;

/**
 * The deployment `cast auth` and `cast login` sign in to: a managed profile's
 * URLs, then the environment (CONVEX_URL, CODE_CHAT_SYNC_WEB_URL), then the
 * ones config.json holds (`cast config convex_url ...`), then codecast.sh.
 * Reading config keeps a self-hosted CLI on its own server, where signing in
 * used to write codecast.sh back over it.
 */
export function signInUrls(
  profile: { convex_url?: string; web_url?: string },
  config: Pick<Config, "convex_url" | "web_url"> | null,
  env: Record<string, string | undefined> = process.env,
): { convexUrl: string; webUrl: string } {
  return {
    convexUrl: profile.convex_url || env.CONVEX_URL || config?.convex_url || CODECAST_CONVEX_URL,
    webUrl: profile.web_url || env.CODE_CHAT_SYNC_WEB_URL || config?.web_url || CODECAST_WEB_URL,
  };
}

/** The web app's origin for links this CLI prints or opens: config's web_url, else the default. */
export function webBaseUrl(): string {
  return readLocalConfig()?.web_url || DEFAULT_WEB_URL;
}
