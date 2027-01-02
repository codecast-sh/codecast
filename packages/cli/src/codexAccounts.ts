// Codex (ChatGPT) account profiles — the OpenAI mirror of ccAccounts.ts, built
// on the same concepts so the whole pipeline (auto-enroll, resnapshot, usage
// cache, mtime-keyed heartbeat payload) stays one shared shape end-to-end.
//
// A Codex "account" is ONE artifact: ~/.codex/auth.json (auth mode + OAuth
// access/refresh/id tokens + account_id). Codex itself stores it as a plain
// 0600 file, so profiles live where the client's own secret lives: a snapshot
// dir per profile (~/.codecast/codex-accounts/<name>/auth.json). That dir
// doubles as a probe target — `codex app-server` honors CODEX_HOME, so
// `account/rateLimits/read` against a snapshot dir returns THAT account's
// limits without touching the live login (verified empirically, jx77vhq).
//
// Token-rotation rules, mirrored from the Claude side:
//   - The ACTIVE account is only ever probed via the real ~/.codex. A probe
//     can refresh tokens; refreshing a COPY of the live grant would rotate the
//     refresh token out from under the login.
//   - DORMANT profiles are only probed via their snapshot dir. A refresh there
//     rewrites the snapshot in place — which is correct: the snapshot is that
//     account's only credential holder, so it stays fresh by construction.
//   - save-on-fresher: whenever the live auth.json is newer than the saved
//     profile covering it (a re-login or codex's own refresh), re-snapshot.

import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { deriveProfileName, isLegacyDerivedName } from "./ccAccounts.js";
import { createMtimeGatedCache } from "./mtimeGatedCache.js";
import { atomicWriteFile } from "./atomicWrite.js";
import { readProfileIndexFile } from "./readForUpdate.js";
import {
  codexHome,
  collectCodexUsageSnapshot,
  fetchRateLimitsViaAppServer,
  isCodexWindowFilled,
  parseRateLimitsReadResult,
  type CodexUsageSnapshot,
} from "./codexUsage.js";
import { defaultConfigDir } from "./config/configDir.js";
import { fetchCodexBackendUsage, mergeCodexUsage } from "./codexBackendUsage.js";
import type { CodexLimitsSeen } from "./codexAppServer.js";
import { nextUsageRetry, type UsageRetryState } from "./usageRetry.js";

export class CodexAccountError extends Error {}

function profilesRoot(): string {
  return path.join(defaultConfigDir(), "codex-accounts");
}

export function profileDir(name: string): string {
  return path.join(profilesRoot(), name);
}

function indexPath(): string {
  return path.join(defaultConfigDir(), "codex-accounts.json");
}

function usageCachePath(): string {
  return path.join(defaultConfigDir(), "codex-usage-accounts.json");
}

function activeAuthPath(): string {
  return path.join(codexHome(), "auth.json");
}

// ---------------------------------------------------------------------------
// auth.json identity (pure, unit-tested)
// ---------------------------------------------------------------------------

import { codexAuthIdentity, decodeCodexAuth, type CodexAuthSummary } from "./codexAuthDecode.js";
export { decodeCodexAuth, type CodexAuthSummary };

export function readActiveCodexAuth(): string | null {
  try {
    return fs.readFileSync(activeAuthPath(), "utf-8");
  } catch {
    return null;
  }
}

export function activeCodexSummary(): CodexAuthSummary {
  return decodeCodexAuth(readActiveCodexAuth());
}

// ---------------------------------------------------------------------------
// Non-secret index + profile snapshots
// ---------------------------------------------------------------------------

export interface CodexProfileMeta {
  reserved_for?: string;
  email?: string;
  account_id?: string;
  plan?: string;
  saved_at?: number;
  /** The name autoSaveActiveCodexProfile derived from the account's email, recorded under that name. It stays through a
   *  re-save, so a later change of the account's email does not make the name look hand-picked. A profile renamed by
   *  hand no longer matches it, so the rename alone is what shares it. */
  auto_named?: string;
}

interface ProfileIndex {
  profiles: Record<string, CodexProfileMeta>;
}

export function readProfileIndex(): ProfileIndex {
  return readProfileIndexFile<CodexProfileMeta>(
    indexPath(),
    (message) => new CodexAccountError(message),
  );
}

function writeProfileIndex(index: ProfileIndex): void {
  atomicWriteFile(indexPath(), JSON.stringify(index, null, 2), { mode: 0o644 });
}

// Same charset rule as Claude profiles — names land in dir names and commands.
const VALID_PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,40}$/i;

/** Snapshot the active login into a named profile dir. Refuses unusable blobs
 * (API-key-only or logged out) so a bad save can't poison a good profile. */
export function saveCodexProfile(name: string, opts: { autoNamed?: boolean } = {}): CodexProfileMeta & { name: string } {
  return storeCodexLogin(name, readActiveCodexAuth(), opts.autoNamed);
}

/** Save the login a sign-in to a further account produced. `already` when this
 *  machine held that account before. */
export function addCodexLogin(raw: string): { name: string; email?: string; already?: boolean } {
  const summary = decodeCodexAuth(raw);
  const active = activeCodexSummary();
  const covering = profileCovering(readProfileIndex(), summary)?.[0];
  if (active.usable && sameLogin(active, summary)) return { name: covering ?? "codex", email: summary.email, already: true };
  const name = enrollCodexLogin(raw);
  // A machine with no Codex login of its own starts using this one.
  if (!active.usable && readActiveCodexAuth() === null) switchCodexAccount(name);
  return { name, email: summary.email, ...(covering ? { already: true } : {}) };
}

/** A second sign-in gets its own temporary CODEX_HOME so a cancelled login
 * cannot sign the machine out or overwrite the grant its sessions use. */
export function enrollCodexLogin(raw: string): string {
  const summary = decodeCodexAuth(raw);
  if (!summary.usable || !summary.account_id || !summary.email) {
    throw new CodexAccountError("Sign in with a ChatGPT account to add it to the pool");
  }
  if (sameLogin(activeCodexSummary(), summary)) {
    throw new CodexAccountError("This account is already active. Choose another ChatGPT account.");
  }
  const index = readProfileIndex();
  const existing = profileCovering(index, summary);
  const name = existing?.[0] ?? deriveProfileName(summary.email, Object.keys(index.profiles));
  return storeCodexLogin(name, raw, !existing).name;
}

function storeCodexLogin(name: string, raw: string | null, autoNamed?: boolean) {
  if (!VALID_PROFILE_NAME.test(name)) throw new CodexAccountError("Invalid Codex profile name");
  const summary = decodeCodexAuth(raw);
  if (!raw || !summary.usable) {
    throw new CodexAccountError(
      "No usable Codex login found — run `codex login` first (API-key logins have no account to save)",
    );
  }
  // No mkdir: the writer creates the directory, and derives 0700 from the 0600
  // it is asked for. Stating the directory mode here too would be a second place
  // to change if auth.json's mode ever moves, which is how the two drift apart.
  const dir = profileDir(name);
  atomicWriteFile(path.join(dir, "auth.json"), raw, { mode: 0o600 });
  const index = readProfileIndex();
  const meta: CodexProfileMeta = {
    email: summary.email,
    account_id: summary.account_id,
    plan: summary.plan,
    saved_at: Date.now(),
    ...(index.profiles[name]?.reserved_for ? { reserved_for: index.profiles[name].reserved_for } : {}),
    ...(autoNamed || index.profiles[name]?.auto_named === name ? { auto_named: name } : {}),
  };
  index.profiles[name] = meta;
  writeProfileIndex(index);
  invalidateCodexAccountsCache();
  return { name, ...meta };
}

export function reserveCodexProfile(name: string, purpose?: string): void {
  const index = readProfileIndex();
  if (!Object.hasOwn(index.profiles, name)) throw new CodexAccountError("Unknown Codex profile");
  index.profiles[name].reserved_for = purpose?.trim() || undefined;
  writeProfileIndex(index);
  invalidateCodexAccountsCache();
}

export function readProfileAuth(name: string): string | null {
  try {
    return fs.readFileSync(path.join(profileDir(name), "auth.json"), "utf-8");
  } catch {
    return null;
  }
}

/** One account, resolved to everything a per-account backend call needs. */
export interface CodexAccountTarget {
  /** Machine-local profile name; undefined when the active login is not
   *  enrolled yet (a fresh `codex login` before the daemon's auto-save). */
  name?: string;
  /** Account identity — account_id, email fallback. The key the usage cache and
   *  the reset-credit ledger both use, because a profile name can be renamed
   *  and the account cannot. */
  account: string;
  email?: string;
  /** The CODEX_HOME whose auth.json speaks for this account: the real ~/.codex
   *  for the active login, that profile's snapshot dir for a dormant one — the
   *  same seam every other per-account probe uses, and never the other way
   *  round (a snapshot of the live grant goes stale the moment codex rotates). */
  home: string;
  active: boolean;
  usage?: CodexUsageSnapshot;
}

/**
 * Resolve `name` (a saved profile) or, with no name, the account this machine
 * is currently logged into. Throws CodexAccountError when there is no such
 * account or no usable login behind it.
 */
export function resolveCodexAccount(name?: string): CodexAccountTarget {
  const active = activeCodexSummary();
  const index = readProfileIndex();
  const usage = readUsageCache().accounts;
  const isActive = (meta: CodexProfileMeta) => sameLogin(active, meta);

  if (name) {
    const meta = index.profiles[name];
    if (!meta) throw new CodexAccountError(`No saved Codex profile "${name}"`);
    const account = meta.account_id || meta.email;
    if (!account) throw new CodexAccountError(`Profile "${name}" has no account identity`);
    const activeHere = isActive(meta);
    return {
      name,
      account,
      email: meta.email,
      home: activeHere ? codexHome() : profileDir(name),
      active: activeHere,
      usage: usage[codexUsageKey(meta, index) ?? account],
    };
  }

  if (!active.usable) throw new CodexAccountError("No Codex account is signed in here (run `codex login`)");
  const account = active.account_id || active.email;
  if (!account) throw new CodexAccountError("The active Codex login carries no account identity");
  return {
    name: Object.entries(index.profiles).find(([, meta]) => isActive(meta))?.[0],
    account,
    email: active.email,
    home: codexHome(),
    active: true,
    usage: usage[codexUsageKey(active, index) ?? account],
  };
}

/** Older meters used the workspace ID. Keep that key for personal logins
 * and split it as soon as two members share a workspace. */
export function codexUsageKey(meta: CodexProfileMeta, index: ProfileIndex): string | undefined {
  if (meta.account_id && meta.email && Object.values(index.profiles).some(p =>
    p.account_id === meta.account_id && p.email && p.email !== meta.email
  )) return JSON.stringify([meta.account_id, meta.email]);
  return meta.account_id || meta.email;
}

function sameLogin(a: CodexProfileMeta, b: CodexProfileMeta): boolean {
  if (a.account_id && b.account_id && a.account_id !== b.account_id) return false;
  if (a.email && b.email) return a.email === b.email;
  return !!a.account_id && a.account_id === b.account_id;
}

/** Keep the newest outgoing grant before changing the file Codex reads.
 * A queued switch names both ends so a later sign-in invalidates it. */
export function switchCodexAccount(name: string, expected?: { from: string; to: string }): string {
  const index = readProfileIndex();
  if (!VALID_PROFILE_NAME.test(name) || !Object.hasOwn(index.profiles, name)) {
    throw new CodexAccountError("Unknown Codex profile");
  }
  const outgoing = readActiveCodexAuth();
  const active = decodeCodexAuth(outgoing);
  const raw = readProfileAuth(name);
  const target = decodeCodexAuth(raw);
  if (!raw || !target.usable || !sameLogin(target, index.profiles[name])) {
    throw new CodexAccountError("Saved Codex login is missing or changed");
  }
  if (expected && index.profiles[name].reserved_for) throw new CodexAccountError("Codex profile is reserved");
  if (expected && (!expected.from || !expected.to || active.email !== expected.from || target.email !== expected.to)) {
    throw new CodexAccountError("Codex login changed since the switch was requested");
  }
  if (active.usable && sameLogin(active, target)) return name;
  if (outgoing !== null || fs.existsSync(activeAuthPath())) {
    if (!active.usable || !(active.email || active.account_id)) {
      throw new CodexAccountError("Cannot preserve the current Codex login");
    }
    const previous = profileCovering(index, active);
    if (previous) saveCodexProfile(previous[0]);
    else autoSaveActiveCodexProfile();
  }
  if (readActiveCodexAuth() !== outgoing || readProfileAuth(name) !== raw) {
    throw new CodexAccountError("Codex credentials changed during the switch");
  }
  atomicWriteFile(activeAuthPath(), raw, { mode: 0o600 });
  atomicWriteFile(path.join(defaultConfigDir(), "codex-active.json"), JSON.stringify({
    key: codexUsageKey(target, index), since: Date.now(),
  }), { mode: 0o600 });
  invalidateCodexAccountsCache();
  return name;
}

/** The saved profile covering a login, matched by workspace and member when
 * both are present. One predicate, because "is this account already saved", "which
 * profile do I re-snapshot into" and "which account is this pane on" are the
 * same question asked three times. */
function profileCovering(
  index: ProfileIndex,
  summary: CodexAuthSummary,
): [string, CodexProfileMeta] | undefined {
  if (!summary.usable || (!summary.account_id && !summary.email)) return undefined;
  return Object.entries(index.profiles).find(
    ([, meta]) => sameLogin(summary, meta),
  );
}

/** The saved profile covering the machine's CURRENT ~/.codex login — the name a
 * pane launched right now records, and the one every live pane is compared
 * against. Undefined when the login is unusable or not enrolled yet: a switch
 * we cannot name must order no restarts. */
export function activeCodexProfileName(): string | undefined {
  return profileCovering(readProfileIndex(), activeCodexSummary())?.[0];
}

/** Enroll the active login as a profile iff none covers it yet (matched by
 * account_id, email fallback) — the daemon calls this so `codex login` is the
 * only manual step, ever. Mirrors autoSaveActiveProfile. */
export function autoSaveActiveCodexProfile(): (CodexProfileMeta & { name: string }) | null {
  const active = activeCodexSummary();
  if (!active.usable || (!active.account_id && !active.email)) return null;
  const index = readProfileIndex();
  if (profileCovering(index, active)) return null;
  return saveCodexProfile(deriveProfileName(active.email, Object.keys(index.profiles)), { autoNamed: true });
}

/** Codex twin of ccAccounts' migrateLegacyProfileNames: rename profiles still
 * carrying the old auto-derived form (email domain's org part) to the current
 * derivation (the local part). A profile is a directory, so the snapshot moves
 * with one rename. Returns the renames performed. */
export function migrateLegacyCodexProfileNames(): Array<{ from: string; to: string }> {
  const index = readProfileIndex();
  const renames: Array<{ from: string; to: string }> = [];
  for (const [name, meta] of Object.entries(index.profiles)) {
    if (!isLegacyDerivedName(name, meta.email)) continue;
    const desired = deriveProfileName(
      meta.email,
      Object.keys(index.profiles).filter((n) => n !== name),
    );
    if (desired === name) continue;
    try {
      fs.renameSync(profileDir(name), profileDir(desired));
    } catch {
      continue; // snapshot dir missing or target blocked — leave the row as-is
    }
    index.profiles[desired] = meta;
    delete index.profiles[name];
    renames.push({ from: name, to: desired });
  }
  if (renames.length) {
    writeProfileIndex(index);
    invalidateCodexAccountsCache();
  }
  return renames;
}

/** Re-snapshot the active login into the profile covering it whenever the live
 * auth.json rotated past the stored copy (compared by last_refresh, mtime as
 * tiebreak-free fallback). Cheap no-op when already in step. */
export function resnapshotIfActiveCodexFresher(): string | null {
  const raw = readActiveCodexAuth();
  const active = decodeCodexAuth(raw);
  if (!raw) return null;
  const match = profileCovering(readProfileIndex(), active);
  if (!match) return null;
  const [name] = match;
  const stored = decodeCodexAuth(readProfileAuth(name));
  if ((active.last_refresh ?? 0) <= (stored.last_refresh ?? 0)) return null;
  try {
    saveCodexProfile(name);
    return name;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-account usage snapshots
// ---------------------------------------------------------------------------

interface UsageCache {
  // Keyed by account_id (email fallback) — same identity the index carries.
  accounts: Record<string, CodexUsageSnapshot>;
  // When each account's ChatGPT-backend supplement may be asked again after a
  // refusal, same keys. Kept beside the snapshots rather than inside one
  // because the heartbeat payload sends a snapshot to Convex through a closed
  // validator: a snapshot carrying an extra field would have the whole account
  // inventory rejected. So this stays local, and only this file reads it.
  backend_retries?: Record<string, UsageRetryState>;
}

export function readUsageCache(): UsageCache {
  try {
    const parsed = JSON.parse(fs.readFileSync(usageCachePath(), "utf-8"));
    if (parsed && typeof parsed.accounts === "object") {
      if (!parsed.backend_retries || typeof parsed.backend_retries !== "object") delete parsed.backend_retries;
      return parsed;
    }
  } catch {}
  return { accounts: {} };
}

export interface CodexUsageRefreshSummary {
  probed: string[];
  skipped: string[];
  failed: Array<{ name: string; reason: string }>;
  // The ChatGPT-backend supplement, reported apart from the app-server probe:
  // it can fail on its own without costing the account its meters.
  backend_failed: Array<{ name: string; reason: string }>;
  backend_deferred: string[]; // still inside a recorded backoff window
}

// How long to leave an account alone once the backend has confirmed it has no
// session window to report.
const BACKEND_AGREED_COOLOFF_MS = 60 * 60 * 1000;

/** The rest state after a backend reading that filled no hole. Not a failure —
 * `failures: 0` keeps it out of the doubling ladder, so the next real refusal
 * starts from the base delay. */
function agreedNoSessionWindow(now: number): UsageRetryState {
  return {
    retry_at: now + BACKEND_AGREED_COOLOFF_MS,
    failures: 0,
    reason: "no session window on this plan",
    failed_at: now,
  };
}

/**
 * Refresh usage for the active login + every dormant profile. Sequence per
 * cycle: enroll/refresh the active profile, probe the active account via the
 * REAL ~/.codex (RPC + rollout-log model mix), then probe each dormant profile
 * via its snapshot dir. Per-account throttle so callers can invoke freely.
 */
export async function refreshCodexUsageSnapshots(
  opts: {
    now?: number;
    minIntervalMs?: number;
    // Test seam: receives the CODEX_HOME to probe (undefined = real home).
    rpcFetch?: (codexHomeDir?: string) => Promise<any | null>;
    // Test seam for the ChatGPT-backend supplement. Receives the same home, so
    // each account is read through its own auth.json. Throwing a
    // CloudApiError here is what drives the per-account backoff.
    backendFetch?: (codexHomeDir: string) => Promise<Omit<CodexUsageSnapshot, "models"> | null>;
    // Called once the profile store is in step with the live login, before any
    // probe: a server running under a profile's own copy of the grant that is
    // now the live one has to stop first (one grant, one process).
    onLoginSettled?: () => void | Promise<void>;
    // A profile that has an app-server of its own running (the daemon's pool) must not get a second one in its
    // home: a probe can rotate the grant's refresh token under the first. This returns how to read that profile's
    // limits through the running server, and the probe takes it instead of starting a process.
    pooled?: (name: string) => (() => Promise<any | null>) | undefined;
  } = {},
): Promise<CodexUsageRefreshSummary> {
  const now = opts.now ?? Date.now();
  const minInterval = opts.minIntervalMs ?? 4 * 60 * 1000;
  const rpcFetch = opts.rpcFetch ?? ((home?: string) => fetchRateLimitsViaAppServer({ codexHome: home }));
  const backendFetch = opts.backendFetch ?? ((home: string) => fetchCodexBackendUsage(home, { now }));
  const summary: CodexUsageRefreshSummary = {
    probed: [],
    skipped: [],
    failed: [],
    backend_failed: [],
    backend_deferred: [],
  };

  // Keep the profile store in step with the live login before probing.
  try {
    autoSaveActiveCodexProfile();
    resnapshotIfActiveCodexFresher();
  } catch {
    /* enrollment is best-effort; probing still works without a profile */
  }
  await Promise.resolve(opts.onLoginSettled?.()).catch(() => {});

  const active = activeCodexSummary();
  const index = readProfileIndex();
  const activeKey = codexUsageKey(active, index);
  const hasAnyCodex = !!activeKey || Object.keys(index.profiles).length > 0;
  if (!hasAnyCodex) return summary;

  const cache = readUsageCache();
  const knownKeys = new Set<string>();
  let wrote = false;

  const probe = async (label: string, key: string, home?: string, models?: boolean, read?: () => Promise<any | null>) => {
    knownKeys.add(key);
    const prev = cache.accounts[key];
    if (prev && now - prev.fetched_at < minInterval) {
      summary.skipped.push(label);
      return;
    }
    let snap: CodexUsageSnapshot | null = null;
    try {
      snap = parseRateLimitsReadResult(await (read ? read() : rpcFetch(home)), now);
    } catch {
      snap = null;
    }
    // The ChatGPT backend supplements what the app-server left blank — most
    // often the five-hour session window, which reads as headroom when absent.
    // The RPC stays authoritative: mergeCodexUsage only fills holes. Skipped
    // while this account is backing off from a refusal, and skipped entirely
    // for a home we cannot name (the active probe passes the real ~/.codex).
    //
    // The trigger names only what the backend is asked FOR. Missing reset
    // credits are not on it: having none is the ordinary state of an account,
    // so treating that as a hole would send every account to the endpoint on
    // every cycle forever.
    const sessionFilled = isCodexWindowFilled(snap?.session);
    const weeklyFilled = isCodexWindowFilled(snap?.weekly);
    const needsBackend = !!(home && (!snap || !sessionFilled || !snap.plan_type || !weeklyFilled));
    if (needsBackend) {
      const retry = cache.backend_retries?.[key];
      // Cooloff is only for "this plan has no 5h window". A missing weekly
      // still has to go to the backend — otherwise a placeholder 0% from
      // rollout logs (or a missed RPC) freezes the week bar empty.
      const onlySessionHole = !!(snap && snap.plan_type && weeklyFilled && !sessionFilled);
      if (retry && now < retry.retry_at && onlySessionHole) {
        summary.backend_deferred.push(label);
      } else {
        try {
          const backend = await backendFetch(home);
          snap = mergeCodexUsage(snap, backend);
          // The backend answered and the hole is still there: this plan has no
          // five-hour window at all (verified on a live Pro account, where both
          // sources report the weekly bucket alone). Asking again every tick
          // would buy nothing, so rest — the app-server keeps the meters fresh
          // meanwhile, and an upgraded plan is picked up within the hour.
          const next = backend && !isCodexWindowFilled(snap?.session) ? agreedNoSessionWindow(now) : undefined;
          if (next) {
            (cache.backend_retries ??= {})[key] = next;
            wrote = true;
          } else if (backend && retry) {
            delete cache.backend_retries![key];
            wrote = true;
          }
        } catch (err) {
          (cache.backend_retries ??= {})[key] = nextUsageRetry(retry, err, now);
          wrote = true;
          summary.backend_failed.push({
            name: label,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    // The active account has the rollout logs to lean on: model mix always,
    // limit windows too when the RPC fails (binary missing, transient error).
    if (models) {
      let logsSnap: CodexUsageSnapshot | null = null;
      try {
        logsSnap = collectCodexUsageSnapshot(now);
      } catch {}
      if (snap) {
        if (logsSnap?.models) snap.models = logsSnap.models;
      } else {
        snap = logsSnap;
      }
    }
    if (snap) {
      // A later probe that found no real windows (RPC miss + placeholder logs)
      // must not wipe a weekly we already had.
      if (prev) {
        const merged = mergeCodexUsage(snap, prev);
        if (merged) {
          snap = {
            ...merged,
            ...(snap.models ? { models: snap.models } : prev.models ? { models: prev.models } : {}),
          };
        }
      }
      cache.accounts[key] = snap;
      summary.probed.push(label);
      wrote = true;
    } else {
      summary.failed.push({ name: label, reason: "rate-limits probe returned nothing" });
    }
  };

  if (activeKey && active.usable) {
    // Real home, never a snapshot copy — a probe here may rotate the live grant
    // and only the live store may absorb that.
    await probe("active", activeKey, codexHome(), true);
  }
  for (const [name, meta] of Object.entries(index.profiles)) {
    const key = codexUsageKey(meta, index);
    if (!key) continue;
    if (activeKey && key === activeKey) {
      knownKeys.add(key);
      continue; // the active probe covers it — never probe the snapshot copy
    }
    if (!decodeCodexAuth(readProfileAuth(name)).usable) {
      summary.skipped.push(name);
      knownKeys.add(key);
      continue;
    }
    await probe(name, key, profileDir(name), false, opts.pooled?.(name));
  }

  if (wrote) {
    for (const key of Object.keys(cache.accounts)) {
      if (!knownKeys.has(key)) delete cache.accounts[key];
    }
    for (const key of Object.keys(cache.backend_retries ?? {})) {
      if (!knownKeys.has(key)) delete cache.backend_retries![key];
    }
    atomicWriteFile(usageCachePath(), JSON.stringify(cache, null, 2), { mode: 0o644 });
    invalidateCodexAccountsCache();
  }
  return summary;
}

/** When a refused turn's own words say the limit ends ("try again at Jan 6th, 2027 1:50 AM", or only the time when that is
 * today), in this machine's time zone, as Codex writes it. The words drop the seconds, so the answer is the minute after.
 * Undefined when they name no time still ahead. */
export function codexRefusalReset(message: string | undefined, now: number): number | undefined {
  const m = message?.match(/try again at (?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th), (\d{4}) )?(\d{1,2}):(\d{2}) ([ap])m/i);
  if (!m) return undefined;
  const at = new Date(now);
  if (m[1]) {
    const month = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(m[1].toLowerCase());
    if (month < 0) return undefined;
    at.setFullYear(Number(m[3]), month, Number(m[2]));
  }
  at.setHours((Number(m[4]) % 12) + (m[6].toLowerCase() === "p" ? 12 : 0), Number(m[5]) + 1, 0, 0);
  return at.getTime() > now ? at.getTime() : undefined;
}

const SAME_RESET_MS = 2 * 60 * 1000;
const sameReset = (a?: number, b?: number) => a !== undefined && b !== undefined && Math.abs(a - b) <= SAME_RESET_MS;

/** What a cloud host heard, apart from the probed meters: the receiver of the laptop's login deletes those at every push,
 *  a token refresh included, and they are kept by workspace, which two members can share. Here each entry is one member's,
 *  under a hash of the login, so a push loses nothing, a reading never passes to another member, and no address is left. */
function heardLimitsPath(): string {
  return path.join(defaultConfigDir(), "codex-limits-heard.json");
}

/** The login's entry, or undefined for one that names no member: an API key, or a ChatGPT login without a readable email. */
function heardKey(login: string | undefined): string | undefined {
  return login && /^chatgpt:[^:]+:.+$/.test(login) ? createHash("sha256").update(login).digest("hex") : undefined;
}

function readHeardLimits(): Record<string, CodexUsageSnapshot> {
  try {
    const parsed = JSON.parse(fs.readFileSync(heardLimitsPath(), "utf-8"));
    if (parsed?.accounts && typeof parsed.accounts === "object") return parsed.accounts;
  } catch {}
  return {};
}

/** What this machine heard of the limits of the login it holds now (recordCodexLimits). */
export function heardCodexLimits(): CodexUsageSnapshot | undefined {
  const key = heardKey(codexAuthIdentity(codexHome()));
  return key ? readHeardLimits()[key] : undefined;
}

/**
 * Save what Codex said of its limits while a turn ran, under the login that ran it. This is the only reading a cloud
 * host has: it never probes, because a probe can rotate the login it shares with the laptop. A refused turn comes with an
 * empty report, so a refusal fills the window its own time names, and a turn that was already running cannot lower it.
 * Answers whether anything was saved.
 */
export function recordCodexLimits(login: string, seen: CodexLimitsSeen, now: number = Date.now()): boolean {
  const key = heardKey(login);
  if (!key) return false;
  const accounts = readHeardLimits();
  const prev = accounts[key];
  const live: Pick<CodexUsageSnapshot, "session" | "weekly"> = {};
  for (const k of ["session", "weekly"] as const) if ((prev?.[k]?.resets_at ?? 0) > now) live[k] = prev[k];

  const next: CodexUsageSnapshot = { ...prev, session: live.session, weekly: live.weekly, fetched_at: now };
  if (seen.refusal) {
    const until = codexRefusalReset(seen.refusal.message, now);
    if (!until) return false;
    const spent = (["weekly", "session"] as const).find((k) => sameReset(live[k]?.resets_at, until))
      ?? (until - now > 5 * 60 * 60 * 1000 + SAME_RESET_MS ? "weekly" : "session");
    next[spent] = { percent: 100, resets_at: sameReset(live[spent]?.resets_at, until) ? live[spent]!.resets_at : until };
  } else {
    const read = parseRateLimitsReadResult({ rateLimits: seen.rateLimits }, now);
    if (!read || (!isCodexWindowFilled(read.session) && !isCodexWindowFilled(read.weekly))) return false;
    for (const k of ["session", "weekly"] as const) {
      const w = read[k];
      if (isCodexWindowFilled(w)) next[k] = sameReset(w.resets_at, live[k]?.resets_at) ? { ...w, percent: Math.max(w.percent, live[k]!.percent) } : w;
    }
    if (read.plan_type) next.plan_type = read.plan_type;
    if (read.credits) next.credits = read.credits;
    // Codex reports many times a turn: the same numbers within a minute are not worth a write.
    const same = (["session", "weekly"] as const).every((k) => next[k]?.percent === prev?.[k]?.percent && (next[k]?.resets_at === prev?.[k]?.resets_at || sameReset(next[k]?.resets_at, prev?.[k]?.resets_at)));
    if (same && now - prev!.fetched_at < 60_000) return false;
  }
  accounts[key] = next;
  // An entry whose windows have all reset says nothing any more.
  for (const [k, u] of Object.entries(accounts)) if (k !== key && !((u.session?.resets_at ?? 0) > now || (u.weekly?.resets_at ?? 0) > now)) delete accounts[k];
  atomicWriteFile(heardLimitsPath(), JSON.stringify({ accounts }, null, 2), { mode: 0o600 });
  return true;
}

// ---------------------------------------------------------------------------
// Heartbeat payload (non-secret) — same shape as the Claude inventory
// ---------------------------------------------------------------------------

export interface CodexAccountsHeartbeatPayload {
  active_email?: string;
  active_since?: number;
  active_uuid?: string; // account_id — same field name as the Claude payload
  /** When the active login's access token runs out: past it, this machine cannot read Codex Cloud until it signs in again. */
  active_expires_at?: number;
  profiles: Array<{
    name: string;
    email?: string;
    reserved_for?: string;
    subscription?: string; // ChatGPT plan ("pro", "plus", …)
    usage?: Omit<CodexUsageSnapshot, "plan_type">;
  }>;
}

const payloadCache = createMtimeGatedCache<CodexAccountsHeartbeatPayload | null>(
  () => [indexPath(), activeAuthPath(), usageCachePath()],
  () => {
    let value: CodexAccountsHeartbeatPayload | null = null;
    try {
      const active = activeCodexSummary();
      const usage = readUsageCache().accounts;
      const index = readProfileIndex();
      const profiles = Object.entries(index.profiles)
        .map(([name, meta]) => {
          const snap = usage[codexUsageKey(meta, index) ?? ""];
          let usageOut: CodexAccountsHeartbeatPayload["profiles"][number]["usage"];
          let plan = meta.plan;
          if (snap) {
            const { plan_type, ...rest } = snap;
            usageOut = rest;
            // The RPC's live plan reading beats the id_token claim saved at
            // snapshot time (upgrades/downgrades show without a re-login).
            if (plan_type) plan = plan_type;
          }
          return { name, email: meta.email, subscription: plan, usage: usageOut, reserved_for: meta.reserved_for };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      if (active.email || active.account_id || profiles.length > 0) {
        let active_since: number | undefined;
        try {
          const stamp = JSON.parse(fs.readFileSync(path.join(defaultConfigDir(), "codex-active.json"), "utf8"));
          if (stamp.key === codexUsageKey(active, index) && Number.isFinite(stamp.since)) active_since = stamp.since;
        } catch { /* no prior switch */ }
        value = { active_since, active_email: active.email, active_uuid: active.account_id, ...(active.access_expires_at ? { active_expires_at: active.access_expires_at } : {}), profiles };
      }
    } catch {
      value = null;
    }
    return value;
  },
);

export function invalidateCodexAccountsCache(): void {
  payloadCache.invalidate();
}

export function getCodexAccountsHeartbeatPayload(): CodexAccountsHeartbeatPayload | null {
  return payloadCache.get();
}
