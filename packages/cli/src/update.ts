// Codecast's self update: one `Updater` from @platform/cli-kit/update plus the
// policy that is ours — where state lives, how a binary is downloaded, which
// keys may vouch for the manifest, what the darwin code signature must say,
// and the command a human types to update. The machine (version comparison,
// channel selection, manifest fetch and validation, checksum verify, the swap
// and the alias) is the package's; nothing about it is codecast specific.
//
// Every function below keeps the signature it had when this file held the
// implementation, so callers (index.ts, daemon.ts, desktopUpdate.ts) are
// unchanged. The per-snippet version labels moved to ./snippetVersions.ts and
// are re-exported here for the same reason.

import * as fs from "node:fs";
import {
  compareVersions,
  createUpdater,
  nodeUpdaterFs,
  type DownloadOptions,
  type Updater,
  type UpdateResult,
  type UpdaterConfig,
} from "@platform/cli-kit/update";
import { execFileSync, spawnSync } from "./proc.js";
import { DARWIN_RELEASE_REQUIREMENT, DARWIN_SIGNING_TEAM, RELEASE_BASE_URL, RELEASE_MANIFEST_SIGNING } from "./releaseTrust.js";
import { getVersion, RUNS_FROM_SOURCE } from "./cliVersion.js";
import { defaultConfigDir } from "./config/configDir.js";
import { isManagedInstall } from "./managedInstall.js";
import { binaryOfBackup, keepReplacedWhileHeld } from "./updateKeep.js";
import type { InstallCause } from "./installLog.js";

export * from "./snippetVersions.js";
export { getVersion, RUNS_FROM_SOURCE };

const VERSION = getVersion();
const CONFIG_DIR = defaultConfigDir();

export { DARWIN_SIGNING_TEAM, RELEASE_BASE_URL, RELEASE_MANIFEST_SIGNING };

type ExecFileSync = typeof execFileSync;
type SpawnSync = typeof spawnSync;

/**
 * Download with curl, which streams to disk and works under launchd where
 * fetch is unreliable. argv only, never a shell: the URL is one argument
 * whatever it contains. curl itself is held to https on every hop and to the
 * byte bound, and the URL it finally read from must be the release origin.
 */
export function makeCurlDownload(exec: ExecFileSync = execFileSync) {
  return async (url: string, dest: string, { maxBytes, origin }: DownloadOptions): Promise<void> => {
    if (!url.startsWith("https://")) throw new Error("download_not_https");
    let effective: string;
    try {
      effective = String(
        exec(
          "curl",
          [
            "-fsSL",
            "--proto", "=https",
            "--proto-redir", "=https",
            "--max-redirs", "3",
            "--max-filesize", String(maxBytes),
            "-o", dest,
            "-w", "%{url_effective}",
            url,
          ],
          { timeout: 180000, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" },
        ),
      ).trim();
    } catch (err) {
      const status = (err as { status?: number | null })?.status;
      throw new Error(`download_curl_${status ?? "failed"}`);
    }
    let landed: URL | null = null;
    try { landed = new URL(effective); } catch {}
    if (!landed || landed.protocol !== "https:" || landed.origin !== origin) {
      try { fs.unlinkSync(dest); } catch {}
      throw new Error("download_redirect_refused");
    }
  };
}

/**
 * On darwin, the downloaded binary must carry a valid signature by our team
 * before it replaces the running one. The check holds only when the running
 * binary is itself signed by that team: a dev build or an install that predates
 * signing has nothing to hold the new one to, and keeps updating as before.
 * Once a client is signed, an unsigned or foreign-signed release is refused;
 * a release built with CODECAST_SKIP_SIGN=1 no longer reaches those clients.
 */
export function makeDarwinSignatureCheck(opts: { spawn?: SpawnSync; platform?: string; execPath?: string } = {}) {
  const spawn = opts.spawn ?? spawnSync;
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const teamOf = (binary: string): string | null | undefined => {
    const r = spawn("/usr/bin/codesign", ["-dv", "--", binary], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 30000 });
    if (r.status !== 0) return undefined;
    return /^TeamIdentifier=(\S+)$/m.exec(`${r.stdout ?? ""}\n${r.stderr ?? ""}`)?.[1] ?? null;
  };
  return async (binary: string): Promise<{ ok: boolean; reason?: string }> => {
    if (platform !== "darwin") return { ok: true };
    if (teamOf(execPath) !== DARWIN_SIGNING_TEAM) return { ok: true };
    const verify = spawn("/usr/bin/codesign", ["--verify", "--strict", "--", binary], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 60000 });
    if (verify.status !== 0) return { ok: false, reason: "invalid" };
    const team = teamOf(binary);
    if (team === undefined) return { ok: false, reason: "unreadable" };
    if (team !== DARWIN_SIGNING_TEAM) return { ok: false, reason: "wrong_team" };
    const ours = spawn("/usr/bin/codesign", ["--verify", "--strict", `-R=${DARWIN_RELEASE_REQUIREMENT}`, "--", binary], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 60000 });
    if (ours.status !== 0) return { ok: false, reason: "wrong_team" };
    return { ok: true };
  };
}

/** How long one read of the release manifest answers `checkForUpdates`. Unless a person presses Update or the CLI
 *  floor moves (deploys.md DP20), this read is how a machine with automatic update on learns of a release, and its
 *  next `cast` command installs it. At the package's default of a day, line hosts sat on 1.1.426 through eight
 *  releases (2026-12-14 to 15). At an hour, a release and any fix for it reach busy machines within the hour, and the
 *  floor's 8 h soak still decides when machines that do not update themselves move. */
export const RELEASE_CHECK_INTERVAL_MS = 60 * 60_000;

/**
 * Where this install's binary lives, whatever the running process was started from. An update renames the old binary
 * to `<binary>.backup` and deletes it (or keeps it, updateKeep.ts), and a host install renames a new one over it. On Linux a command that starts in
 * that moment is told its own path is `codecast.backup`, or `codecast.backup (deleted)`; written into the `cast`
 * link, that left a shared server without `cast` (Dec 28 2026).
 */
export function installedPath(execPath = process.execPath): string {
  return binaryOfBackup(execPath.replace(/ \(deleted\)$/, ""));
}

/** The production updater, with any field overridable for a test. */
export function createCodecastUpdater(overrides: Partial<UpdaterConfig> = {}): Updater {
  const execPath = overrides.execPath ?? installedPath();
  return createUpdater({
    // Shown as "Downloading cast v1.2.3..." — the name a human types, which is
    // what they are waiting on.
    productName: "cast",
    binaryName: "codecast",
    aliasName: "cast",
    currentVersion: VERSION,
    releaseBaseUrl: RELEASE_BASE_URL,
    stateDir: CONFIG_DIR,
    updateCommand: "cast update",
    manifestSigning: RELEASE_MANIFEST_SIGNING,
    download: makeCurlDownload(),
    verifyPlatformSignature: makeDarwinSignatureCheck(),
    checkIntervalMs: RELEASE_CHECK_INTERVAL_MS,
    execPath,
    ...overrides,
    fs: keepReplacedWhileHeld(overrides.fs ?? nodeUpdaterFs, { binary: execPath, running: overrides.currentVersion ?? VERSION, log: overrides.log }),
  });
}

export const updater = createCodecastUpdater();

/** Reads each address once, so the manifest judged is the manifest installed. */
function readOnce(fetchFn: typeof fetch): typeof fetch {
  const read = new Map<string, Promise<{ status: number; bytes: ArrayBuffer }>>();
  return (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!read.has(url)) read.set(url, fetchFn(url).then(async (r) => ({ status: r.status, bytes: await r.arrayBuffer() })));
    const { status, bytes } = await read.get(url)!;
    return new Response(bytes, { status });
  }) as typeof fetch;
}

/**
 * Install what latest.json names, the same version again included, and never
 * one older than the version running: latest.json only moves forward
 * (docs/architecture/cli-releases.md), and an old one still carries a valid
 * signature. The updater's own stamp says so only from a machine's second
 * update on.
 */
export async function installLatest(overrides: Partial<UpdaterConfig> = {}): Promise<UpdateResult> {
  const once = createCodecastUpdater({ ...overrides, fetch: readOnce(overrides.fetch ?? fetch) });
  const latest = await once.fetchManifest();
  if (latest && compareVersions(latest.version, overrides.currentVersion ?? VERSION) < 0) return { success: false, error: "older_release_refused" };
  return once.performUpdate();
}

export async function checkForUpdates(force = false): Promise<string | null> {
  return updater.checkForUpdates(force);
}

export function isDevMode(): boolean {
  return updater.isDevMode();
}

/** How this binary got here. Every channel ships the same self-swapping
 *  binary (npm/install.js, the Homebrew formula), so the channel alone never
 *  blocks an update; running from source or a folder this user cannot write
 *  does, and the device page disables Update for those. */
export type Distribution = "installer" | "brew" | "npm" | "source";

export function installChannel(
  execPath = installedPath(),
  devMode = isDevMode(),
  writable = (dir: string) => { try { fs.accessSync(dir, fs.constants.W_OK); return true; } catch { return false; } },
  managed: (execPath: string) => boolean = isManagedInstall,
): { distribution: Distribution; can_self_update: boolean } {
  if (devMode) return { distribution: "source", can_self_update: false };
  const distribution: Distribution = /\/Cellar\/|\/homebrew\//i.test(execPath) ? "brew" : /\/node_modules\//.test(execPath) ? "npm" : "installer";
  const dir = execPath.slice(0, Math.max(execPath.lastIndexOf("/"), 1));
  return { distribution, can_self_update: writable(dir) && !managed(execPath) };
}

export function updateRecentlyFailed(version: string): boolean {
  return updater.updateRecentlyFailed(version);
}

export function recordUpdateFailure(version: string): void {
  updater.recordUpdateFailure(version);
}

/** Printed where an update was asked for on a managed install. */
export const MANAGED_UPDATE_NOTE = `cast was installed by your organization (${process.execPath}); it updates when your MDM installs a newer Codecast.pkg.`;

export const SOURCE_UPDATE_NOTE = "cast is running from a source checkout; update it with git pull instead.";

/** How a newer version gets onto this machine, for a line that names one without installing it. */
export function howToUpdate(devMode = isDevMode(), managed = isManagedInstall()): string {
  return devMode ? SOURCE_UPDATE_NOTE : managed ? MANAGED_UPDATE_NOTE : "install it with: cast update";
}

/** performUpdate's error when it skipped the round because another process
 *  is updating this install (updateRetry.ts exclusiveUpdate). */
export const UPDATE_IN_PROGRESS = "update_in_progress";

/** The update lock sits beside the binary it guards (the updater's `<binary>.new`): two config dirs (a CODECAST_DIR
 *  override, another HOME) updating one install still meet at it. */
export const updateLockPath = (execPath = installedPath()): string => `${execPath}.update.lock`;

/** Install the newest release. `cause` says who wanted it, for the line it leaves in installs.jsonl. */
export async function performUpdate(cause: InstallCause): Promise<{ success: boolean; error?: string }> {
  // A root-owned binary (Codecast.pkg from an MDM) is not this user's to
  // replace; the organization ships the next version (managedInstall.ts).
  if (!isDevMode() && isManagedInstall()) {
    console.error(MANAGED_UPDATE_NOTE);
    return { success: false, error: "managed_install" };
  }
  if (isDevMode()) return { success: false, error: "dev_mode" };
  // Loaded here, off the boot graph: only an update needs it.
  const [{ exclusiveUpdate, updateWithRetry }, { recordedInstall }] = await Promise.all([import("./updateRetry.js"), import("./installLog.js")]);
  const result = await exclusiveUpdate(updateLockPath(), () => recordedInstall({ configDir: CONFIG_DIR, from: VERSION, cause }, () => updateWithRetry(() => installLatest())));
  // Callers print their own "Update failed" line without the reason, so name it
  // here. Dev mode is a refusal, not a failure, and stays quiet; so is a round
  // skipped because another updater is installing.
  if (!result.success && result.error && result.error !== "dev_mode" && result.error !== UPDATE_IN_PROGRESS) {
    console.error("Update failed:", result.error);
  }
  return { success: result.success, error: result.error };
}

/** Keep `cast` beside the binary pointing at it. Between an update's two renames the binary is missing, and the link stays as it is. */
export function ensureCastAlias(binary = installedPath(), up: Pick<Updater, "ensureAlias"> = updater): void {
  if (fs.existsSync(binary)) up.ensureAlias();
}

/** The "Run 'cast update'" notice, for a person at a terminal only: an agent's shell has no terminal, the daemon updates on its own, and an agent would only pass the command on to its person. */
export function showUpdateNotice(availableVersion: string, terminal = !!process.stderr.isTTY): void {
  if (!terminal) return;
  updater.showUpdateNotice(availableVersion);
}
