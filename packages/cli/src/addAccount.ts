// Saving an account a person just signed into from the web, beside the ones
// this machine holds (daemon.ts startLoginFlow and startCodexAddFlow `add`).
// Apart from ccAccounts.ts and codexAccounts.ts because only the daemon needs it.
import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { promisify } from "util";
import {
  CcAccountError, credentialHealth, deriveProfileName, fetchAccountIdentity, ignoreMissingItem, invalidateAccountsCache, normalizeField,
  oauthOf, profileMeta, profileStoreKeychainService, readActiveCredentialAsync, readProfileIndex, readStoreCredentialsAsync, useProfile,
  writeProfileIndex, writeProfileSecretAsync, type CcProfile,
} from "./ccAccounts.js";
import { ccCredentialFile, useFileStore } from "./ccKeychain.js";
import { codecastPath } from "./codecastDir.js";
import {
  activeAuthPath, activeCodexSummary, decodeCodexAuth, enrollCodexLogin, profileCovering,
  readProfileIndex as readCodexProfileIndex, sameLogin, switchCodexAccount,
} from "./codexAccounts.js";

const execFileAsync = promisify(execFile);

/** Where sign-ins to a further account land while nobody knows yet whose they
 *  are: a directory for each attempt, outside the saved profiles' stores, so no
 *  profile name can be mistaken for one. */
const newLoginRoot = (): string => codecastPath("claude-new-login");

/** An empty credential store for one attempt. What earlier attempts left goes,
 *  or waits for the next one when it cannot: this one's name is its own. */
export async function newClaudeLoginDir(): Promise<string> {
  await clearNewClaudeLogins().catch(() => {});
  await fs.promises.mkdir(newLoginRoot(), { recursive: true, mode: 0o700 });
  return (await fs.promises.mkdtemp(path.join(newLoginRoot(), "attempt-"))).normalize("NFC");
}

/** Drop every attempt's login: its keychain item, then its directory. */
export async function clearNewClaudeLogins(): Promise<void> {
  for (const entry of await fs.promises.readdir(newLoginRoot()).catch(() => [] as string[])) {
    const dir = path.join(newLoginRoot(), entry).normalize("NFC");
    if (!useFileStore()) {
      await execFileAsync("/usr/bin/security", ["delete-generic-password", "-s", profileStoreKeychainService(dir)], { timeout: 30_000 }).catch(ignoreMissingItem);
    }
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export interface EnrolledAccount {
  name: string;
  email?: string;
  /** The account was in use on this machine already, so nothing was saved. */
  already?: boolean;
  /** The machine had no Claude login, so this one became it. */
  active?: boolean;
}

/** True only when every place the machine's login can be was read and holds
 *  none. A read that failed proves nothing: the login live sessions run on may
 *  sit behind it. */
async function machineHasNoLogin(): Promise<boolean> {
  try {
    if (await readActiveCredentialAsync(true) !== null) return false;
    return await fs.promises.stat(ccCredentialFile()).then(() => false, (err) => err?.code === "ENOENT");
  } catch {
    return false;
  }
}

/** Save the account a browser signed into in `dir` (newClaudeLoginDir), and on
 *  a machine with no Claude login of its own make it that. */
export async function enrollSignedInAccount(dir: string, opts: { fetchImpl?: typeof fetch; now?: number } = {}): Promise<EnrolledAccount> {
  try {
    const { already, ...saved } = await saveSignedInAccount(dir, opts);
    if (await machineHasNoLogin() && await useProfile(saved.name).then(() => true, () => false)) return { ...saved, active: true };
    return already ? { ...saved, already } : saved;
  } finally {
    await clearNewClaudeLogins().catch(() => {});
  }
}

/** As a profile of its own. An account saved here whose login had expired gets
 *  this one; one that still works keeps the login its sessions are renewing. A
 *  teammate's pooled copy is not the person's own login, so it does not stand
 *  in for one. */
async function saveSignedInAccount(dir: string, opts: { fetchImpl?: typeof fetch; now?: number }): Promise<EnrolledAccount> {
  const now = opts.now ?? Date.now();
  const storeRaw = await readStoreCredentialsAsync(dir, true);
  const health = credentialHealth(storeRaw, now);
  const token = oauthOf(storeRaw)?.accessToken;
  if (!storeRaw || !health.usable || typeof token !== "string" || !token) {
    throw new CcAccountError(`the sign-in left no usable login (${health.reason ?? "empty"})`);
  }
  const identity = await fetchAccountIdentity(token, opts);
  const same = (other: { uuid?: string; email?: string } | null | undefined): boolean => {
    const uuid = normalizeField(other?.uuid);
    if (uuid && identity.uuid) return uuid === normalizeField(identity.uuid);
    return !!identity.email && normalizeField(other?.email) === normalizeField(identity.email);
  };
  const index = readProfileIndex();
  const saved = Object.entries(index.profiles).find(([, meta]) => !meta.pool_share_id && same(meta));
  if (saved && !saved[1].login_expired_at) return { name: saved[0], email: identity.email ?? saved[1].email, already: true };
  const name = saved?.[0] ?? deriveProfileName(identity.email, Object.keys(index.profiles));
  const profile: CcProfile = {
    credentials: JSON.parse(storeRaw),
    oauthAccount: {
      ...(identity.uuid ? { accountUuid: identity.uuid } : {}),
      ...(identity.email ? { emailAddress: identity.email } : {}),
    },
    saved_at: now,
  };
  await writeProfileSecretAsync(name, profile);
  const fresh = readProfileIndex();
  const { login_expired_at: _cleared, ...kept } = fresh.profiles[name] ?? {};
  fresh.profiles[name] = { ...kept, ...profileMeta(profile) };
  writeProfileIndex(fresh);
  invalidateAccountsCache();
  return { name, email: identity.email };
}

/** Save the login a sign-in to a further account produced. `already` when this
 *  machine held that account before. */
export function addCodexLogin(raw: string): { name: string; email?: string; already?: boolean } {
  const summary = decodeCodexAuth(raw);
  const active = activeCodexSummary();
  const covering = profileCovering(readCodexProfileIndex(), summary)?.[0];
  if (active.usable && sameLogin(active, summary)) return { name: covering ?? "codex", email: summary.email, already: true };
  const name = enrollCodexLogin(raw);
  // A machine with no Codex login of its own starts using this one.
  if (!active.usable && !fs.lstatSync(activeAuthPath(), { throwIfNoEntry: false })) switchCodexAccount(name);
  return { name, email: summary.email, ...(covering ? { already: true } : {}) };
}
