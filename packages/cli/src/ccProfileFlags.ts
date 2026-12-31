// Flags stamped on a saved profile in the profile index (CcProfileMeta): an
// organization's refusal of subscription access, set by the daemon's usage
// refresh, and a reservation for one job, set by a person. The heartbeat
// reports both, and auto-switch reads them (fallbackProfiles).
import * as fs from "fs";
import * as path from "path";
import { defaultConfigDir } from "./config/configDir.js";
import { CcAccountError, assertValidProfileName, invalidateAccountsCache, readAccountTokenValue, readProfileIndex, writeProfileIndex, type CcProfileMeta } from "./ccAccounts.js";

/** The account's organization refuses subscription OAuth: the 403 Claude
 *  Code shows as "Your organization has disabled Claude subscription access".
 *  The usage endpoint throws it as a CloudApiError, the model probe as a
 *  CcAccountError quoting the body; both carry the provider's wording. */
export function isOrgAccessRefusal(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /oauth_not_allowed_for_organization|not allowed for this organization/i.test(message);
}

/** The setup-token itself was revoked: the model probe's 401 "OAuth access
 *  token has been revoked". It never comes back, so only a new token helps. */
export function isTokenRevocation(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /HTTP 401\b/.test(message) && /\brevoked\b/i.test(message);
}

/** Stamp (or clear, with `at` null) one profile's setup-token as revoked. The
 *  profile then reads as refused everywhere (access_refused_at), a live login
 *  beside it included: every launch and every pool copy uses the token first.
 *  Unmarked, a revoked account kept its last reading, its week rolled over on
 *  paper, and ten machines moved onto it as the emptiest one (2026-12-30).
 *  Storing or removing the token clears it. A probe passes the token it asked
 *  about, so a late answer about an old token says nothing about its replacement. */
export function setTokenRevoked(name: string, at: number | null, probed?: string): void {
  if (probed !== undefined && readAccountTokenValue(name) !== probed) return;
  const index = readProfileIndex();
  const meta = index.profiles[name];
  if (meta && !!meta.token_revoked !== (at !== null)) {
    const { access_refused_at: _at, token_revoked: _revoked, ...rest } = meta;
    index.profiles[name] = at === null ? rest : { ...rest, access_refused_at: at, token_revoked: true };
    writeProfileIndex(index);
  }
  invalidateAccountsCache();
}

/** Refuse to move sessions onto a profile whose token is known revoked. A
 *  switch queued before the refusal was seen would otherwise take the machine
 *  off a working account and back onto the dead token. */
export function assertSwitchTarget(name: string): void {
  assertValidProfileName(name);
  if (!readProfileIndex().profiles[name]?.token_revoked) return;
  throw new CcAccountError(`"${name}"'s token was revoked. Store a new one (cast accounts token ${name}), or remove it to use the saved login.`);
}

/** The flags a re-save of the same profile keeps: a new login says nothing
 *  about its reservation or its setup-token. */
export function keptFlags(prev: Partial<CcProfileMeta> | undefined): Partial<CcProfileMeta> {
  return {
    ...(prev?.reserved_for ? { reserved_for: prev.reserved_for } : {}),
    ...(prev?.token_revoked ? { access_refused_at: prev.access_refused_at, token_revoked: true as const } : {}),
  };
}

/** The marks a machine was set up with, under ~/.codecast: purpose by account
 *  email. Setup writes it before the machine's daemon can sign in, so a pooled
 *  copy arrives already reserved (reservationFor). */
export const ACCOUNT_MARKS_FILE = "cc-account-marks.json";

/** Every reservation on this machine, by account email: what a machine it sets
 *  up is given. */
export function reservationsByAccount(): Record<string, string> {
  const marks: Record<string, string> = {};
  for (const { email, reserved_for } of Object.values(readProfileIndex().profiles)) {
    if (email && reserved_for) marks[email.trim().toLowerCase()] = reserved_for;
  }
  return marks;
}

/** What an account new to this machine is reserved for, by the marks it was
 *  set up with. A marks file that cannot be read throws: the account stays off
 *  the machine rather than arriving open to any work. */
export function reservationFor(email: string): string | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(defaultConfigDir(), ACCOUNT_MARKS_FILE), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const purpose = JSON.parse(raw)?.[email.trim().toLowerCase()];
  return typeof purpose === "string" && purpose ? purpose : undefined;
}

/** Keep saved profiles for one job (`purpose`), or give them back with null.
 *  Returns the names whose reservation changed; an unknown name throws. */
export function setReserved(names: readonly string[], purpose: string | null): string[] {
  const index = readProfileIndex();
  const unknown = names.filter((n) => !index.profiles[n]);
  if (unknown.length) throw new CcAccountError(`no saved profile named ${unknown.join(", ")} (cast accounts ls)`);
  const changed: string[] = [];
  for (const name of names) {
    const { reserved_for: prev, ...rest } = index.profiles[name];
    if ((prev ?? null) === purpose) continue;
    index.profiles[name] = purpose ? { ...rest, reserved_for: purpose } : rest;
    changed.push(name);
  }
  if (changed.length) {
    writeProfileIndex(index);
    invalidateAccountsCache();
  }
  return changed;
}

/** Stamp (or clear, with `at` null) an account's org refusal on every profile
 *  covering it, leaving a revoked token's own mark alone (setTokenRevoked).
 *  Returns the profile names whose stamp changed. */
export function setAccessRefused(key: string, at: number | null): string[] {
  const index = readProfileIndex();
  const changed: string[] = [];
  for (const [name, meta] of Object.entries(index.profiles)) {
    if ((meta.uuid || meta.email) !== key || meta.token_revoked || !!meta.access_refused_at === (at !== null)) continue;
    const { access_refused_at: _prev, ...rest } = meta;
    index.profiles[name] = at === null ? rest : { ...rest, access_refused_at: at };
    changed.push(name);
  }
  if (changed.length) {
    writeProfileIndex(index);
    invalidateAccountsCache();
  }
  return changed;
}
