// Where Claude Code keeps its login on macOS, as a name rather than a literal.
//
// Until 2.1 there was one item for the machine: service "Claude Code-credentials".
// From 2.1 a session that sets CLAUDE_CONFIG_DIR reads a DIFFERENT item, whose
// service carries the first 8 hex chars of sha256 of the config dir path, and
// whose account is $USER unless the name has characters the keychain rule
// rejects. Verified on 2.1.263 (ct-49530): with CLAUDE_CONFIG_DIR pointed at an
// empty dir, claude reported "Not logged in" while the machine item held a live
// login, and authenticated off an item planted under the computed name — so the
// scoped item is not an addition to the old one, it REPLACES it for that
// session. A codecast that only knows the old name reads and writes a login the
// session never looks at.
//
// Claude hashes the env value exactly as spelled: /tmp/x and /private/tmp/x are
// two different items, and only the spelling in CLAUDE_CONFIG_DIR matched.
// Reads therefore try both spellings (a caller may hold the resolved path), and
// writes take the spelling they were given, which is the one the session set.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, execFileAsync, keychainReadAsync } from "./proc.js";

/** The machine-wide item, and the prefix every scoped item extends. */
export const LEGACY_CC_KEYCHAIN_SERVICE = "Claude Code-credentials";

// Claude Code refuses an account name outside this set (SSO logins like
// first@example.com) and stores the item under CC_KEYCHAIN_FALLBACK_ACCOUNT.
const ACCOUNT_PATTERN = /^[a-zA-Z0-9._-]+$/;
const CC_KEYCHAIN_FALLBACK_ACCOUNT = "claude-code-user";

export interface CcKeychainItem {
  service: string;
  /** The "acct" attribute Claude Code writes. Reads match on service alone (an
   * item created by an older build can carry an account our rule never
   * reproduces); writes need a name, and this is the one Claude Code expects. */
  account: string;
}

/** The config dir the session runs under, or undefined for the machine login. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.CLAUDE_CONFIG_DIR?.trim() || undefined;
}

/** The account name Claude Code stores its item under. */
export function ccKeychainAccount(env: NodeJS.ProcessEnv = process.env): string {
  let user: string;
  try {
    user = env.USER || env.USERNAME || os.userInfo().username;
  } catch {
    return CC_KEYCHAIN_FALLBACK_ACCOUNT;
  }
  return ACCOUNT_PATTERN.test(user) ? user : CC_KEYCHAIN_FALLBACK_ACCOUNT;
}

function scopedService(configDir: string): string {
  const digest = createHash("sha256").update(configDir.normalize("NFC")).digest("hex");
  return `${LEGACY_CC_KEYCHAIN_SERVICE}-${digest.slice(0, 8)}`;
}

/** The config dir as spelled, plus its resolved form when they differ. */
function configDirSpellings(configDir: string): string[] {
  try {
    const resolved = fs.realpathSync(configDir);
    if (resolved !== configDir) return [configDir, resolved];
  } catch {
    // A config dir that does not exist yet still names an item; keep the raw path.
  }
  return [configDir];
}

/**
 * Every item that may hold this session's login, best first. The machine item
 * comes last when a config dir is set (a machine that never ran a scoped claude
 * has only the old item) and is the only candidate when none is.
 */
export function ccKeychainReadItems(configDir = claudeConfigDir()): CcKeychainItem[] {
  const account = ccKeychainAccount();
  const services = configDir ? configDirSpellings(configDir).map(scopedService) : [];
  services.push(LEGACY_CC_KEYCHAIN_SERVICE);
  return [...new Set(services)].map((service) => ({ service, account }));
}

/**
 * The one item to write. A scoped session must NOT also get the machine item
 * updated: the two hold different accounts by design, so writing both would
 * overwrite the machine login with the session's.
 */
export function ccKeychainWriteItem(configDir = claudeConfigDir()): CcKeychainItem {
  return {
    service: configDir ? scopedService(configDir) : LEGACY_CC_KEYCHAIN_SERVICE,
    account: ccKeychainAccount(),
  };
}

/** `security` argv that reads one candidate's password. */
export function ccKeychainReadArgs(item: CcKeychainItem): string[] {
  return ["find-generic-password", "-s", item.service, "-w"];
}

/** Where Claude Code keeps its login as a file: Linux, older CC, and the file
 *  store ccAccounts uses off macOS and in sandboxed tests. $HOME over
 *  os.homedir(): bun caches the latter at startup, breaking $HOME-sandboxed
 *  tests; real environments always have HOME set. */
export function ccCredentialFile(): string {
  return path.join(process.env.HOME || os.homedir(), ".claude", ".credentials.json");
}

/** The file form of the login, or null when there is none. */
export function readCredentialFile(): string | null {
  const f = ccCredentialFile();
  return fs.existsSync(f) ? fs.readFileSync(f, "utf-8") : null;
}

export function readCredentialFileAsync(): Promise<string | null> {
  return fs.promises.readFile(ccCredentialFile(), "utf-8").catch(() => null);
}

/**
 * Read the current CC credential. On macOS it lives in the Keychain, under the
 * items above; falls back to the file form (Linux / older CC).
 */
export function readLocalCredential(): string | null {
  for (const item of ccKeychainReadItems()) {
    try {
      return execFileSync("security", ccKeychainReadArgs(item), { encoding: "utf-8" }).trim();
    } catch {}
  }
  return readCredentialFile();
}

/**
 * The same read for the daemon's timers: the keychain call runs off the loop
 * with a timeout. A `security` call takes tens of milliseconds on an idle
 * machine and seconds on a loaded one, and the credential tick asks every
 * minute.
 */
export async function readLocalCredentialAsync(strict = false): Promise<string | null> {
  for (const item of ccKeychainReadItems()) {
    try {
      return await keychainReadAsync(ccKeychainReadArgs(item));
    } catch (error) {
      if (strict && (error as { code?: number }).code !== 44) throw error;
    }
  }
  return readCredentialFileAsync();
}

export function keychainWriteArgs(item: CcKeychainItem, content: string): string[] {
  return ["add-generic-password", "-U", "-a", item.account, "-s", item.service, "-w", content];
}

export async function writeKeychainItemAsync(item: CcKeychainItem, content: string): Promise<void> {
  try {
    await execFileAsync("/usr/bin/security", keychainWriteArgs(item, content), { encoding: "utf-8", timeout: 30_000 });
  } catch {
    // execFile errors can include the password argument.
    throw new Error("Could not write the keychain item");
  }
}

export function existingAccount(meta: string): string {
  const account = meta.match(/"acct"<blob>="([^"]*)"/)?.[1];
  if (!account) throw new Error("Cannot determine the existing keychain account");
  return account;
}

/** Resolve the exact write target before exchanging a one-use refresh token.
 * Only item-not-found permits creating a new account under the default name. */
export async function activeWriteItemAsync(): Promise<CcKeychainItem> {
  const item = ccKeychainWriteItem();
  try {
    const meta = await keychainReadAsync(["find-generic-password", "-s", item.service]);
    return { ...item, account: existingAccount(meta) };
  } catch (error) {
    if ((error as { code?: number }).code === 44) return item;
    throw error;
  }
}

/** The keychain item's account attribute ("acct"). CC created the item, so
 * use the default name only when the item does not exist. */
export function keychainAcct(item: CcKeychainItem): string {
  try {
    const meta = execFileSync("security", ["find-generic-password", "-s", item.service], {
      encoding: "utf-8",
    });
    return existingAccount(meta);
  } catch (error) {
    const e = error as { code?: number; status?: number };
    if (e.code === 44 || e.status === 44) return item.account;
    throw error;
  }
}

/** Whether a Mac account has a login keychain. The first sign-in at the Mac's
 *  own screen makes it, so an account only ever reached over ssh or run by
 *  launchd has none: every write there fails, and the status probe
 *  (keychainStatus.ts) reads the same as a lock. The home folder is the
 *  account's own, as `security` takes it, whatever $HOME says. */
export function hasLoginKeychain(home = os.userInfo().homedir): boolean {
  // A person who made another keychain their default has this file.
  if (fs.existsSync(path.join(home, "Library", "Preferences", "com.apple.security.plist"))) return true;
  try {
    return fs.readdirSync(path.join(home, "Library", "Keychains")).some((f) => /\.keychain(-db)?$/.test(f));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Whether this machine's Claude credentials live in files, as Claude Code
 *  keeps its own where no keychain is. CC_ACCOUNTS_FORCE_FILE decides it by
 *  hand: 1 for files, 0 for the keychain. */
export function useFileStore(platform: NodeJS.Platform = process.platform, home?: string): boolean {
  const forced = process.env.CC_ACCOUNTS_FORCE_FILE;
  return platform !== "darwin" || forced === "1" || (forced !== "0" && !hasLoginKeychain(home));
}
