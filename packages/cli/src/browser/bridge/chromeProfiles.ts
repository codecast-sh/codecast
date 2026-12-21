/**
 * Which of the human's Chrome profiles the bridge works in. "Chrome" here is
 * any of HUMAN_BROWSERS (Chrome, Brave, Edge): each loads the Web Store
 * extension under the same id and keeps its profiles the same way, so every
 * installed one is read and a profile is named by its browser and directory
 * together (profileRef).
 *
 * Chrome opens a URL handed to it on the command line in its last-used
 * profile unless `--profile-directory` names one. The extension lives in
 * some profiles and not others, and a `chrome-extension://<id>/` URL opened
 * in a profile without it becomes `chrome-extension://invalid`
 * (ERR_BLOCKED_BY_CLIENT). So every page the CLI opens for the extension
 * (pairing, wake) names the profile that holds it, chosen here.
 *
 * Chrome records each installed extension, Web Store or unpacked, under
 * `extensions.settings.<id>` in the profile's `Secure Preferences` (older
 * builds: `Preferences`); a non-empty `disable_reasons` means it is turned off.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { listRealProfiles, type RealProfile } from "../profile.js";
import { browserUserDataRoot, CHROMIUM_BROWSERS, HUMAN_BROWSERS, type HumanBrowser } from "../chromiumBrowsers.js";
import { BRIDGE_EXTENSION_ID } from "./protocol.js";

/**
 * A profile's name across browsers, as the bridge stores it (pairing codes,
 * the pinned default, a connected profile's `dir`): the bare directory for
 * Chrome, which is every name written before other browsers, and
 * `<browser>:<dir>` for the rest. No profile directory holds a colon.
 */
export function profileRef(p: Pick<RealProfile, "browser" | "dir">): string {
  return p.browser === "chrome" ? p.dir : `${p.browser}:${p.dir}`;
}

/** The browser a stored profile name belongs to; Chrome when it names none. */
export function browserOfRef(ref: string | undefined): HumanBrowser {
  const prefix = ref?.match(/^([a-z]+):/)?.[1];
  return HUMAN_BROWSERS.find((b) => b === prefix) ?? "chrome";
}

/** Each human browser's user-data root on this machine (null when it is not installed). */
export function humanBrowserRoots(): Record<HumanBrowser, string | null> {
  return Object.fromEntries(HUMAN_BROWSERS.map((b) => [b, browserUserDataRoot(b)])) as Record<HumanBrowser, string | null>;
}

/** A profile of one of the human browsers. */
export type BrowserProfile = RealProfile & { browser: HumanBrowser };

export interface ExtensionProfiles {
  /** False when no browser's profile list could be read (none installed, WSL, an unreadable Local State): callers then fall back to Chrome's own choice. */
  known: boolean;
  /** Every profile, browser by browser in HUMAN_BROWSERS order, each browser's last used first. */
  all: BrowserProfile[];
  /** The profiles with the extension installed and enabled. */
  withExtension: BrowserProfile[];
}

function extensionEnabledIn(profileDir: string): boolean {
  for (const file of ["Secure Preferences", "Preferences"]) {
    let prefs: any;
    try {
      prefs = JSON.parse(fs.readFileSync(path.join(profileDir, file), "utf-8"));
    } catch {
      continue;
    }
    const entry = prefs?.extensions?.settings?.[BRIDGE_EXTENSION_ID];
    if (!entry) continue;
    const reasons = entry.disable_reasons;
    const disabled = (Array.isArray(reasons) && reasons.length > 0) || (typeof reasons === "number" && reasons !== 0) || entry.state === 0;
    return !disabled;
  }
  return false;
}

export function extensionProfiles(roots: Partial<Record<HumanBrowser, string | null>> = humanBrowserRoots()): ExtensionProfiles {
  const all: BrowserProfile[] = [];
  const withExtension: BrowserProfile[] = [];
  for (const browser of HUMAN_BROWSERS) {
    const root = roots[browser];
    if (!root) continue;
    const profiles = listRealProfiles(browser, root) as BrowserProfile[];
    all.push(...profiles);
    withExtension.push(...profiles.filter((p) => extensionEnabledIn(path.join(root, p.dir))));
  }
  if (all.length === 0) return { known: false, all: [], withExtension: [] };
  return { known: true, all, withExtension };
}

/**
 * The profile the bridge uses, deterministically: the one pinned at the last
 * successful pairing (a profileRef) while it still has the extension, else,
 * in the first browser (HUMAN_BROWSERS order) with the extension anywhere,
 * that browser's last-used profile if it has it, else its first by directory
 * name ("Default", "Profile 1", "Profile 2", …). Null when none has it.
 */
export function pickBridgeProfile(found: ExtensionProfiles, pinned?: string): BrowserProfile | null {
  const pin = found.withExtension.find((p) => profileRef(p) === pinned);
  if (pin) return pin;
  // One browser only: a last-used profile in a second browser is no reason
  // to leave the first, where the extension may already be paired.
  const candidates = found.withExtension.filter((p) => p.browser === found.withExtension[0]?.browser);
  return (
    candidates.find((p) => p.lastUsed) ??
    [...candidates].sort((a, b) => a.dir.localeCompare(b.dir, undefined, { numeric: true }))[0] ??
    null
  );
}

/** Chrome's last-used profile, when it has the extension and is not connected: the one a person clicking Pair is looking at. */
export function unconnectedLastUsed(found: ExtensionProfiles, isLive: (p: BrowserProfile) => boolean): BrowserProfile | null {
  // Each browser has its own last-used profile: the one not connected yet is where the Pair click came from.
  return found.withExtension.find((c) => c.lastUsed && !isLive(c)) ?? null;
}

/** A `--profile` argument matched against a profile's name, directory, profileRef or signed-in email (case-insensitive). */
export function matchProfile(profiles: BrowserProfile[], query: string): BrowserProfile | null {
  const q = query.trim().toLowerCase();
  return profiles.find((p) => p.dir.toLowerCase() === q || profileRef(p).toLowerCase() === q || p.name.toLowerCase() === q || p.email?.toLowerCase() === q) ?? null;
}

/** How a profile reads in output: `"Work" (alex@x.com, Profile 2)`, with the browser named when it is not Chrome: `"Work" (Brave, Profile 2)`. */
export function describeProfile(p: RealProfile): string {
  const browser = p.browser === "chrome" ? "" : `${CHROMIUM_BROWSERS[p.browser].name}, `;
  return `"${p.name}" (${browser}${p.email ? `${p.email}, ` : ""}${p.dir})`;
}
