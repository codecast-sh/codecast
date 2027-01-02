// Saving an account a person just signed into from the web, beside the ones
// this machine holds (daemon.ts startLoginFlow and startCodexAddFlow `add`).
// Apart from ccAccounts.ts and codexAccounts.ts because only the daemon needs it.
import {
  CcAccountError, credentialHealth, deleteProfileStoreAsync, deriveProfileName, fetchAccountIdentity, invalidateAccountsCache,
  normalizeField, oauthOf, profileMeta, readProfileIndex, readProfileStoreCredentialsAsync, writeProfileIndex, writeProfileSecretAsync,
  type CcProfile,
} from "./ccAccounts.js";
import {
  activeCodexSummary, decodeCodexAuth, enrollCodexLogin, profileCovering, readActiveCodexAuth,
  readProfileIndex as readCodexProfileIndex, sameLogin, switchCodexAccount,
} from "./codexAccounts.js";

/** The store a sign-in to a further account writes into while nobody knows yet
 *  whose it is. Never a saved profile: enrollSignedInAccount empties it. */
export const NEW_ACCOUNT_STORE = "new-account-sign-in";

export interface EnrolledAccount {
  name: string;
  email?: string;
  /** The account was in use on this machine already, so nothing was saved. */
  already?: boolean;
}

/** Save the account a browser signed into in NEW_ACCOUNT_STORE as a profile of
 *  its own. An account saved here whose login had expired gets this one; one
 *  that still works keeps the login its sessions are renewing. A teammate's
 *  pooled copy is not the person's own login, so it does not stand in for one. */
export async function enrollSignedInAccount(
  opts: { fetchImpl?: typeof fetch; now?: number } = {},
): Promise<EnrolledAccount> {
  const now = opts.now ?? Date.now();
  try {
    const storeRaw = await readProfileStoreCredentialsAsync(NEW_ACCOUNT_STORE, true);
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
    const name = saved?.[0] ?? deriveProfileName(identity.email, [...Object.keys(index.profiles), NEW_ACCOUNT_STORE]);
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
  } finally {
    await deleteProfileStoreAsync(NEW_ACCOUNT_STORE).catch(() => {});
  }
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
  if (!active.usable && readActiveCodexAuth() === null) switchCodexAccount(name);
  return { name, email: summary.email, ...(covering ? { already: true } : {}) };
}
