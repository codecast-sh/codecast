/**
 * The Chromium browsers cast knows: where each keeps its profiles, its app or
 * binary, the Keychain item that seals its cookies, and how its main process
 * is named. A person runs the Codecast extension in one of HUMAN_BROWSERS;
 * the others are channels a separate (managed) browser can be cloned from.
 *
 * All of them load Chrome Web Store extensions under the same id and speak
 * the same chrome.* and CDP APIs, so the bridge is the same in each; only
 * these facts differ.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type ChromeChannel = "chrome" | "canary" | "chromium" | "brave" | "edge";

/** The browsers the extension bridge looks in, in the order a tie between them is broken. */
export const HUMAN_BROWSERS = ["chrome", "brave", "edge"] as const satisfies readonly ChromeChannel[];
export type HumanBrowser = (typeof HUMAN_BROWSERS)[number];

interface ChromiumBrowser {
  /** What a person calls it. */
  name: string;
  /** The app bundle's name on macOS, which is also its executable's and its main process's. */
  macApp: string;
  /** User data, under ~/Library/Application Support on macOS and ~/.config on Linux. */
  macData: string;
  linuxData: string;
  linuxBins: string[];
  /** The login Keychain item holding the cookie encryption password (macOS). */
  safeStorage: { service: string; account: string };
  /** The main process's executable, by file name. */
  executable: RegExp;
}

const CHROME_KEY = { service: "Chrome Safe Storage", account: "Chrome" };

export const CHROMIUM_BROWSERS: Record<ChromeChannel, ChromiumBrowser> = {
  chrome: {
    name: "Chrome",
    macApp: "Google Chrome",
    macData: "Google/Chrome",
    linuxData: "google-chrome",
    linuxBins: ["google-chrome", "google-chrome-stable"],
    safeStorage: CHROME_KEY,
    executable: /(^|\/)(Google Chrome|chrome|google-chrome(-stable)?)$/,
  },
  canary: {
    name: "Chrome Canary",
    macApp: "Google Chrome Canary",
    macData: "Google/Chrome Canary",
    linuxData: "google-chrome-unstable",
    linuxBins: ["google-chrome-unstable"],
    safeStorage: CHROME_KEY,
    executable: /(^|\/)(Google Chrome Canary|google-chrome-unstable)$/,
  },
  chromium: {
    name: "Chromium",
    macApp: "Chromium",
    macData: "Chromium",
    linuxData: "chromium",
    linuxBins: ["chromium", "chromium-browser"],
    safeStorage: { service: "Chromium Safe Storage", account: "Chromium" },
    executable: /(^|\/)(Chromium|chromium(-browser)?)$/,
  },
  brave: {
    name: "Brave",
    macApp: "Brave Browser",
    macData: "BraveSoftware/Brave-Browser",
    linuxData: "BraveSoftware/Brave-Browser",
    linuxBins: ["brave-browser", "brave"],
    safeStorage: { service: "Brave Safe Storage", account: "Brave" },
    executable: /(^|\/)(Brave Browser|brave(-browser)?)$/,
  },
  edge: {
    name: "Edge",
    macApp: "Microsoft Edge",
    macData: "Microsoft Edge",
    linuxData: "microsoft-edge",
    linuxBins: ["microsoft-edge", "microsoft-edge-stable", "msedge"],
    safeStorage: { service: "Microsoft Edge Safe Storage", account: "Microsoft Edge" },
    executable: /(^|\/)(Microsoft Edge|microsoft-edge(-stable)?|msedge)$/,
  },
};

/** Root of a browser's user data on this machine, or null when it has none. */
export function browserUserDataRoot(channel: ChromeChannel, home = os.homedir(), platform = process.platform): string | null {
  const b = CHROMIUM_BROWSERS[channel];
  const root = platform === "darwin" ? path.join(home, "Library/Application Support", b.macData) : path.join(home, ".config", b.linuxData);
  return fs.existsSync(root) ? root : null;
}

/** A browser's executable on this machine, or null when it is not installed at a known place. */
export function browserBinary(channel: ChromeChannel, home = os.homedir(), platform = process.platform): string | null {
  const b = CHROMIUM_BROWSERS[channel];
  const probes = platform === "darwin"
    ? ["/Applications", path.join(home, "Applications")].map((dir) => path.join(dir, `${b.macApp}.app/Contents/MacOS/${b.macApp}`))
    : b.linuxBins.flatMap((bin) => [`/usr/bin/${bin}`, `/snap/bin/${bin}`]);
  return probes.find((p) => fs.existsSync(p)) ?? null;
}

/** Which human browser a process's executable is, or null for any other. */
export function humanBrowserOfExecutable(executable: string): HumanBrowser | null {
  return HUMAN_BROWSERS.find((b) => CHROMIUM_BROWSERS[b].executable.test(executable)) ?? null;
}
