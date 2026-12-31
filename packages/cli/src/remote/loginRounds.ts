/**
 * The daemon's rounds of the Claude login and the provider keys to this
 * laptop's hosts. The laptop is canonical: a login or key travels one way, and
 * a local key store that is gone for good (loginsGone.ts) clears the one on each host.
 *
 * A push that fails on an ordinary host ends its round and is tried again on
 * the next tick. One that fails on a machine that only gets renewals
 * (recordsHost.ts copiesTo) may fail for good (no python3 there, a held lock),
 * so it is said once, the round goes on to the other hosts, and that machine
 * waits RENEWAL_RETRY_MS.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { agentAuthHostKey, isMissing } from "./agentAuth.js";
import { credentialPushHosts, readHosts } from "../browser/cloudHost.js";
import { copiesTo, hasKeys, registeredId } from "./recordsHost.js";
import { copyCredentialToRemoteAsync, copyProviderKeysToRemoteAsync, readPushableCredentialAsync, type RemoteHost } from "./session-move.js";

export const RENEWAL_RETRY_MS = 30 * 60_000;

export interface LoginRoundsDeps {
  /** The hosts to push to now, their reservations just read. */
  hosts: () => Promise<RemoteHost[]>;
  /** The provider key store's text, null when there is none (readKeyStore). Throws when it is there and cannot be read. */
  readKeys: () => string | null;
  /** Whether a store that is not there is gone for good, read afresh at each call. Until then the hosts keep theirs. */
  keysGone: () => boolean;
  /** Continues the remote sessions parked on an expired login; how many. */
  revive: () => Promise<number>;
  /** A host whose keys went because this laptop has none, or that keeps them by its never-touch list. */
  cleared?: (host: RemoteHost) => void;
  log: (line: string) => void;
  now?: () => number;
}

/** The key store's text; null only when there is no such file, since null clears the store on the hosts. Throws for one that is damaged: it says nothing about the keys. */
export function readKeyStore(file: string): string | null {
  if (isMissing(file)) return null;
  const text = fs.readFileSync(file, "utf-8");
  let store: unknown;
  // Without the parser's own message, which can quote the text.
  try { store = JSON.parse(text); } catch { /* not a store, said below */ }
  if (!store || typeof store !== "object" || Array.isArray(store)) throw new Error("it is damaged");
  return text;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
/** A machine's name across a new address, for what is remembered about it. */
const machine = (host: RemoteHost) => registeredId(host) ?? agentAuthHostKey(host);

export class LoginRounds {
  private claudeRunning = false;
  private claudeHash: string | null = null;
  private claudeSkipReason: string | null = null;
  /** A changed login landed somewhere and the sessions waiting for it were not continued yet. */
  private claudeNews = false;
  private keysRunning = false;
  private keysHash: string | null = null;
  private keysUnread: string | null = null;
  /** Machines whose keys were only renewed, or stayed by their never-touch list (`held`): of which store, and when to try again. */
  private keysOwed = new Map<string, { hash: string; retryAt?: number; held?: true }>();
  /** Machines cleared since this laptop has no keys. One that was asleep is not in it, and is cleared once it wakes. */
  private keysCleared = new Set<string>();
  private whys = new Map<string, string>();
  private failures = new Map<string, string>();

  constructor(private readonly deps: LoginRoundsDeps) {}

  /** Whether the host gets renewals at most. Says why once per machine and reason, whichever of its logins comes first. */
  renewalsOnly(host: RemoteHost): boolean {
    const { signIns, home, why } = copiesTo(host), id = machine(host);
    if (home) { this.whys.delete(id); return false; }
    if (why && this.whys.get(id) !== why) {
      this.whys.set(id, why);
      this.deps.log(`[REMOTE-AUTH] ${agentAuthHostKey(host)} ${signIns === "none" ? "gets no sign-ins" : "only gets renewals"}: ${why}`);
    }
    return true;
  }

  /** Logs a failed renewal once per machine and reason. */
  private failed(tag: string, what: string, host: RemoteHost, err: unknown): void {
    const id = `${what} ${machine(host)}`;
    if (this.failures.get(id) === reasonOf(err)) return;
    this.failures.set(id, reasonOf(err));
    this.deps.log(`[${tag}] ${what} not renewed on ${agentAuthHostKey(host)}: ${reasonOf(err)}`);
  }

  async claude(reason: string, opts: { onlyIfChanged?: boolean } = {}): Promise<void> {
    if (this.claudeRunning) return;
    this.claudeRunning = true;
    try {
      if (opts.onlyIfChanged) {
        const { cred } = await readPushableCredentialAsync();
        if (cred && sha(cred) === this.claudeHash) return; // in step, the common case
      }
      const hosts = await this.deps.hosts();
      if (!hosts.length) return;
      let hash: string | null = null;
      for (const host of hosts) {
        const renewal = this.renewalsOnly(host);
        let res: Awaited<ReturnType<typeof copyCredentialToRemoteAsync>>;
        try {
          res = await copyCredentialToRemoteAsync(host);
        } catch (err) {
          if (!renewal) throw err;
          this.failed("REMOTE-AUTH", "Claude login", host, err);
          continue;
        }
        if (!res.pushed) { // an unpushable credential is unpushable everywhere
          // Once per distinct reason, not every tick: the state is what matters ("local login is down"), not the polling.
          if (res.reason !== this.claudeSkipReason) {
            this.deps.log(`[REMOTE-AUTH] push skipped (${reason}): ${res.reason}`);
            this.claudeSkipReason = res.reason ?? "unknown";
          }
          return;
        }
        hash = sha(res.cred!);
        // A login that lands where its last renewal failed is news there, changed since or not.
        if (this.failures.delete(`Claude login ${machine(host)}`) || hash !== this.claudeHash) this.claudeNews = true;
        this.deps.log(`[REMOTE-AUTH] ${res.said ? `${agentAuthHostKey(host)}: ${res.said}` : `pushed fresh credential to ${agentAuthHostKey(host)}`} (${reason})`);
      }
      if (!hash) {
        // Every host was a failed renewal: the login counts as pushed, and the forced round tries it again.
        const { cred } = await readPushableCredentialAsync();
        if (cred) this.claudeHash = sha(cred);
        return;
      }
      this.claudeSkipReason = null;
      this.claudeHash = hash;
      // A changed credential is the recovery event for remote sessions parked on
      // "Login expired" (CC re-reads the store on its next turn), so nudge them.
      if (this.claudeNews) {
        this.claudeNews = false;
        this.deps.revive()
          .then((n) => { if (n > 0) this.deps.log(`[REMOTE-AUTH] queued continue for ${n} auth-blocked remote session(s)`); })
          .catch((err) => this.deps.log(`[REMOTE-AUTH] remote auth revive failed: ${reasonOf(err)}`));
      }
    } catch (err) {
      this.deps.log(`[REMOTE-AUTH] credential push failed (${reason}): ${reasonOf(err)}`);
    } finally {
      this.claudeRunning = false;
    }
  }

  /**
   * With `onlyIfChanged` and an unchanged store, only a machine the last round merely renewed is looked at: it gets
   * the whole store once it takes everything, and a failed renewal is tried again when its wait is over. While there
   * are no keys here, each machine not cleared yet is too. A store that
   * cannot be read says nothing about the keys, so its round asks no host and changes nothing.
   */
  async keys(reason: string, opts: { onlyIfChanged?: boolean } = {}): Promise<void> {
    if (this.keysRunning) return;
    this.keysRunning = true;
    try {
      let blob: string | null;
      try {
        blob = this.deps.readKeys();
        this.keysUnread = null;
      } catch (err) {
        if (this.keysUnread !== reasonOf(err)) this.deps.log(`[REMOTE-KEYS] the provider key store cannot be read, so the hosts keep theirs (${reason}): ${reasonOf(err)}`);
        this.keysUnread = reasonOf(err);
        return;
      }
      if (blob === null && !this.deps.keysGone()) return;
      const hash = blob === null ? "∅" : sha(blob), changed = hash !== this.keysHash, clears = !hasKeys(blob);
      if (!clears) this.keysCleared.clear();
      const uncleared = () => clears && credentialPushHosts(readHosts()).some((h) => !this.keysCleared.has(h.id));
      if (opts.onlyIfChanged && !changed && !this.keysOwed.size && !uncleared()) return; // in step, the common case
      const hosts = await this.deps.hosts();
      if (!hosts.length) return;
      const now = (this.deps.now ?? Date.now)();
      const pushed: string[] = [];
      let kept = false;
      for (const host of hosts) {
        const renewal = this.renewalsOnly(host), id = machine(host), owed = this.keysOwed.get(id);
        const due = !owed ? (clears ? !this.keysCleared.has(id) : changed) : (!renewal && !owed.held) || owed.hash !== hash || now >= (owed.retryAt ?? Infinity);
        if (opts.onlyIfChanged && !due) continue;
        // Asked again before each host: the person's Keep, or the keys themselves, can arrive while the round is under way.
        if (blob === null && !this.deps.keysGone()) { kept = true; break; }
        try {
          const res = await copyProviderKeysToRemoteAsync(host, blob);
          if (clears) this.deps.cleared?.(host);
          if (res.said) {
            this.keysOwed.set(id, renewal ? { hash } : { hash, held: true, retryAt: now + RENEWAL_RETRY_MS });
            this.failures.delete(`provider keys ${id}`);
            if (changed || !owed || (renewal && owed.retryAt)) this.deps.log(`[REMOTE-KEYS] ${agentAuthHostKey(host)}: ${res.said} (${reason})`);
          } else {
            this.keysOwed.delete(id);
            if (changed || owed || (clears && !this.keysCleared.has(id))) pushed.push(agentAuthHostKey(host));
            if (clears) this.keysCleared.add(id);
          }
        } catch (err) {
          if (!renewal) throw err;
          this.keysOwed.set(id, { hash, retryAt: now + RENEWAL_RETRY_MS });
          this.failed("REMOTE-KEYS", "provider keys", host, err);
        }
      }
      if (!kept) this.keysHash = hash;
      if (pushed.length) this.deps.log(`[REMOTE-KEYS] pushed provider keys to ${pushed.join(", ")} (${reason}${clears ? ", cleared" : ""})`);
    } catch (err) {
      this.deps.log(`[REMOTE-KEYS] provider-key push failed (${reason}): ${reasonOf(err)}`);
    } finally {
      this.keysRunning = false;
    }
  }
}
