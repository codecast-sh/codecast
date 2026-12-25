/**
 * Automatic screenshots after page-changing commands.
 *
 * The inline-image pipeline already exists end to end: a command prints one
 * marker line (inlineImage.ts), the daemon parser lifts it onto the message,
 * sync uploads it, the web renders it under the command. What was missing is
 * the discipline of using it — agents forget to run `shot`, so most browser
 * threads are text-only. This module closes that gap by capturing a small
 * screenshot after every verb that can change what the page shows, so a
 * browsing thread documents itself.
 *
 * Kept small and quiet on purpose:
 *  - ~800px-wide JPEG, downscaled inside Chrome (ShotOptions.maxWidth), so an
 *    auto shot costs tens of kilobytes, not a retina PNG.
 *  - Deduped per tab: the capture is hashed and compared with the previous
 *    auto shot for that tab. A press that changed nothing emits nothing. The
 *    hash lives in a file because every `cast` invocation is a new process.
 *  - Failure is silence: a screenshot that cannot be taken must never fail
 *    the action it was documenting.
 *
 * Defaults are per audience (autoShotsEnabled): on for a human at a terminal,
 * on for explicit cloud browser targets, off for other agent sessions. Overrides:
 * `--no-shot` on any acting command for one call, or persistently via the
 * shared config file (`cast browser shots on|off` → browser.auto_shots).
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { screenshot } from "./actions.js";
import { UNMASKABLE, withFieldsMasked } from "./fieldValues.js";
import { browserDestination } from "./bridge/real.js";
import { ownerKey } from "./owner.js";
import { browserHome } from "./profile.js";
import type { PageSession } from "./instance.js";
import { readSharedConfig, writeSharedConfig } from "../config/sharedConfig.js";
import { MAX_IMAGE_SIZE } from "../syncService.js";
import { agentTempPath, TEMP_FILE_MODE } from "../tempFiles.js";
import { SHOT_TEMP_KIND } from "./shotFile.js";
import { defaultConfigDir } from "../config/configDir.js";

export const AUTO_SHOT_MAX_WIDTH = 800;
const AUTO_SHOT_JPEG_QUALITY = 60;
/** The action is done; a capture that stalls may not hold its command much longer. */
const AUTO_SHOT_TIMEOUT_MS = 8_000;

// ---------------------------------------------------------- verb classification

// Verbs that can change what the page shows. Everything else — snapshot, text,
// find, console, network, tabs, eval, shot, wait — only reads, and an auto
// shot after a read would spam the thread with pictures of nothing happening.
const MUTATING = new Set([
  "open", "goto", "back", "forward", "reload",
  "click", "click-at", "press", "select", "upload",
]);

/**
 * Should this step trigger an auto shot? `type` only counts when it submits:
 * keystrokes into a field are mid-flow, the page that matters is the one the
 * submit produces.
 */
export function isMutatingStep(verb: string, args: string[] = []): boolean {
  if (verb === "type") return args.includes("--submit");
  return MUTATING.has(verb);
}

// ------------------------------------------------------------------- settings

/** Show a cloud browser selected with --on inside the conversation.
 * Ordinary agent sessions stay quiet. An explicit machine setting wins. */
export function autoShotsEnabled(
  configDir = defaultConfigDir(),
  agentSession: boolean = ownerKey() !== null,
  destination = browserDestination(),
): boolean {
  const configured = readSharedConfig(configDir).browser?.auto_shots;
  if (typeof configured === "boolean") return configured;
  return !agentSession || destination !== undefined;
}

export function setAutoShots(on: boolean, configDir = defaultConfigDir()): void {
  const config = readSharedConfig(configDir);
  writeSharedConfig(configDir, { ...config, browser: { ...config.browser, auto_shots: on } });
}

/** Drop the override and return to the audience default. */
export function clearAutoShots(configDir = defaultConfigDir()): void {
  const config = readSharedConfig(configDir);
  const { auto_shots: _dropped, ...browser } = config.browser ?? {};
  writeSharedConfig(configDir, { ...config, browser });
}

// ------------------------------------------------------------------- dedupe

/** How many tabs' last hashes are kept. */
export const MAX_HASHES = 500;

function hashStorePath(stateDir: string): string {
  return path.join(stateDir, "auto-shots.json");
}

function readHashes(stateDir: string): Record<string, string> {
  try {
    const parsed = JSON.parse(fs.readFileSync(hashStorePath(stateDir), "utf-8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * True when `hash` differs from the previous auto shot of this tab, recording
 * it for the next invocation. Last-write-wins under concurrent agents is fine:
 * the worst outcome is one extra screenshot, not a lost one.
 */
export function recordIfChanged(targetId: string, hash: string, stateDir = browserHome()): boolean {
  const map = readHashes(stateDir);
  if (map[targetId] === hash) return false;
  // Re-inserted, so the object's order is oldest write first.
  delete map[targetId];
  map[targetId] = hash;
  // The engine keys a tab by its session (`engine:<session>`) and no caller
  // there knows the live set to prune by, so the store is capped here: the
  // tabs written longest ago go first. A dropped tab costs one repeat shot.
  const keys = Object.keys(map);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_HASHES))) delete map[stale];
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(hashStorePath(stateDir), JSON.stringify(map));
  return true;
}

/** Drop hash entries for tabs that no longer exist. Piggybacks on callers
 *  that already know the live tab set (the built-in driver's `tabs`); the
 *  cap in recordIfChanged bounds the store for the rest. */
export function pruneHashes(liveTargetIds: Set<string>, stateDir = browserHome()): void {
  const map = readHashes(stateDir);
  const kept = Object.fromEntries(Object.entries(map).filter(([id]) => liveTargetIds.has(id)));
  if (Object.keys(kept).length !== Object.keys(map).length) {
    fs.writeFileSync(hashStorePath(stateDir), JSON.stringify(kept));
  }
}

// ------------------------------------------------------------------- capture

/**
 * The seam between this module and whatever drives the browser. `cast browser`
 * has more than one engine (the built-in CDP driver, agent-browser), and the
 * auto-shot policy — when to fire, dedupe, size, opt-outs — must be identical
 * across them. An engine supplies exactly two things: small JPEG bytes of the
 * visible page, and a stable key for the tab in whatever namespace it uses.
 */
export interface AutoShotSource {
  /** JPEG of the viewport, at most AUTO_SHOT_MAX_WIDTH pixels wide. */
  capture(): Promise<Buffer>;
  /** Stable per-tab key: the dedupe store is keyed by it. */
  tabKey: string;
}

/** A tab with a CDP session of cast's own: the built-in driver's, or one opened for the shot. */
export function cdpAutoShotSource(page: PageSession): AutoShotSource {
  return {
    tabKey: page.targetId,
    capture: () => withFieldsMasked(page, (masked) => {
      if (!masked) throw new Error(UNMASKABLE);
      return screenshot(page, {
        format: "jpeg",
        quality: AUTO_SHOT_JPEG_QUALITY,
        maxWidth: AUTO_SHOT_MAX_WIDTH,
        timeoutMs: AUTO_SHOT_TIMEOUT_MS,
      });
    }),
  };
}

/**
 * Capture a small screenshot of the tab if it visibly changed since the last
 * auto shot. Returns the written file's path, or null when the shot was
 * suppressed (opted out, unchanged page, or capture failed). Never throws —
 * a screenshot that cannot be taken must never fail the action it documents.
 *
 * `shotFlag` is commander's `--no-shot` value: false means the user opted out
 * of this one command; undefined/true mean no opinion.
 */
export async function maybeAutoShot(source: AutoShotSource, shotFlag?: boolean): Promise<string | null> {
  if (shotFlag === false || !autoShotsEnabled()) return null;
  try {
    const buf = await source.capture();
    if (buf.length > MAX_IMAGE_SIZE) return null; // never inline something sync would drop
    const hash = crypto.createHash("sha256").update(buf).digest("hex");
    if (!recordIfChanged(source.tabKey, hash)) return null;
    // 0700 directory, 0600 file, swept after a day — an auto shot is the
    // page as it looked, and /tmp made that readable to every account on
    // the machine, forever (tempFiles.ts, ct-49556).
    const out = agentTempPath(SHOT_TEMP_KIND, `cast-autoshot-${Date.now()}-${process.pid}.jpg`);
    fs.writeFileSync(out, buf, { mode: TEMP_FILE_MODE });
    return out;
  } catch {
    return null;
  }
}
