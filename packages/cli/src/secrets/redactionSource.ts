// Vault values for the daemon's known-value redaction (knownValueRedaction.ts).
//
// Every value the user can read in the Vault, on every machine they run a
// daemon, so a secret echoed by a command or pasted into a prompt becomes
// `[redacted:known:<name>]` before the transcript syncs (docs/architecture/vault.md).
//
// The store's 60 s tick calls refresh(), and so does every `cast vault` read
// before it hands a value out (refreshDaemonRedaction). That asks
// /cli/vault/redaction-version, a cheap query, and fetches
// /cli/vault/redaction-digests only when the version moved: salted digests that
// find a value in a text and do not contain it, since every agent on this
// machine can send the same request. They come in pages, and count only once
// every page is here. A server without that route is asked for
// the values themselves, which live in this closure and nowhere else. Nothing
// here logs, persists or throws a value, and log lines name counts and HTTP
// statuses.
// A network failure keeps the last good set (a value stays redacted through an
// outage); a refused token clears it, since that user can no longer read them.

import * as fs from "node:fs";
import { defaultConfigDir } from "../config/configDir.js";
import { readHookToken } from "../hookIdentity.js";
import type { DigestFeed, DigestList } from "../digestMatcher.js";
import type { KnownValue } from "../knownValueRedaction.js";
import { hookPortFile } from "../loopbackIdentity.js";

/** The daemon's loopback route that polls the Vault now (daemon.ts startHookServer); the hook token admits it. */
export const VAULT_REFRESH_PATH = "/hook/vault-refresh";

/**
 * Ask this machine's daemon to poll the Vault before a read hands a value out,
 * so a value stored or rotated within the last tick is already redacted when
 * the command's output reaches a transcript. It answers once the poll landed.
 * Best effort and bounded: with no daemon here nothing syncs a transcript.
 */
export async function refreshDaemonRedaction(configDir = defaultConfigDir(), timeoutMs = 5_000): Promise<void> {
  try {
    const port = parseInt(fs.readFileSync(hookPortFile(configDir), "utf-8").trim(), 10);
    const token = readHookToken(configDir);
    if (!(port > 0) || !token) return;
    await fetch(`http://127.0.0.1:${port}${VAULT_REFRESH_PATH}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch { /* no daemon, or a slow one: the next tick covers it */ }
}

export type VaultRedactionDeps = {
  /** `paused`: no poll reaches the server and the held values stay (the daemon's rejected token). */
  endpoint: () => { siteUrl: string; apiToken: string; paused?: boolean } | null;
  log?: (line: string) => void;
  fetch?: typeof fetch;
};

export type VaultRedactionSource = {
  /** The values, from a server too old to send digests; else empty. */
  values: () => KnownValue[];
  digests: () => DigestList | null;
  /**
   * Resolves true when the held set changed, after a poll that started no
   * earlier than this call. A call made while a poll runs waits for one more
   * after it, shared with every other call made meanwhile: the running poll
   * may have read the version before a write this caller has just seen.
   */
  refresh: () => Promise<boolean>;
  /** True once a poll has said what this user's values are: all of them, or that there are none to read (not signed in, token refused, a server without the Vault). A failed or paused poll says nothing. */
  settled: () => boolean;
  /** Why the last poll said nothing, in plain words; null after one that did. */
  lastError: () => string | null;
};

class Refused extends Error {}
class NoVault extends Error {}
class Moved extends Error {
  constructor() { super("the Vault kept changing while its list was read"); }
}
class BadAnswer extends Error {
  constructor(readonly status: number, urlPath: string) { super(`HTTP ${status} from ${urlPath}`); }
}

function plainError(e: unknown): string {
  if (e instanceof BadAnswer) return `the server answered with an error (HTTP ${e.status})`;
  if (/^(TimeoutError|AbortError)$/.test((e as Error)?.name ?? "")) return "the server did not answer in time";
  if (e instanceof Moved) return e.message;
  return "the server could not be reached";
}

const VERSION_TIMEOUT_MS = 20_000;
// The values decrypt every secret the user can read, which on a busy server
// has taken 30 s. Aborting sooner never records the version, so every tick
// asks again and the server does the whole decrypt each minute for nothing.
const VALUES_TIMEOUT_MS = 120_000;
/** How often a list that changed between two of its pages is begun again before the poll gives up, for the next one to try. */
const PAGED_READS = 3;

type Page = DigestFeed & { version?: string; next?: unknown; changed?: boolean };

/**
 * Every page of the digests, each asked for where the one before it ends, or
 * nothing: a list short of a page must never stand for the whole. A server
 * from before the pages sends the whole list and no `next`.
 */
async function readPages(ask: (from?: unknown) => Promise<Page>): Promise<Page[]> {
  for (let tries = 0; tries < PAGED_READS; tries++) {
    const pages: Page[] = [];
    for (let from: unknown; ; ) {
      const page = await ask(from);
      if (page.changed) break;
      if (page.next === undefined) return [page];
      pages.push(page);
      if (page.next === null) return pages;
      from = page.next;
    }
  }
  throw new Moved();
}

export function vaultRedactionSource(deps: VaultRedactionDeps): VaultRedactionSource {
  const doFetch = deps.fetch ?? fetch;
  let held: KnownValue[] = [];
  let digests: DigestList | null = null;
  let version: string | null = null;
  let settled = false;
  let lastError: string | null = null;
  let token: string | null = null;
  let inflight: Promise<boolean> | null = null;
  let queued: Promise<boolean> | null = null;

  const post = async (siteUrl: string, apiToken: string, urlPath: string, timeoutMs = VERSION_TIMEOUT_MS, more = {}): Promise<any> => {
    const res = await doFetch(`${siteUrl}${urlPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: apiToken, ...more }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401 || res.status === 403) throw new Refused();
    if (res.status === 404) throw new NoVault();
    const json = (await res.json().catch(() => null)) as any;
    if (/^Unauthorized/.test(String(json?.error ?? ""))) throw new Refused();
    if (!res.ok || !json || json.error) throw new BadAnswer(res.status, urlPath);
    return json;
  };

  const clear = (why: string): boolean => {
    const had = held.length > 0 || !!digests;
    held = [];
    digests = null;
    version = null;
    if (had) deps.log?.(`[VAULT-REDACTION] cleared: ${why}`);
    return had;
  };

  const poll = async (): Promise<boolean> => {
    const ep = deps.endpoint();
    if (!ep) { settled = true; return clear("not signed in"); }
    if (ep.paused) { lastError = "this machine's sign-in was refused"; return false; }
    // Another account's version string says nothing about this one's values.
    if (ep.apiToken !== token) { token = ep.apiToken; version = null; }
    try {
      const { version: current } = await post(ep.siteUrl, ep.apiToken, "/cli/vault/redaction-version");
      if (version !== null && current === version) return false;
      const began = Date.now();
      const sent = await readPages((from) => post(ep.siteUrl, ep.apiToken, "/cli/vault/redaction-digests", VALUES_TIMEOUT_MS, { pages: true, from })).catch((e) => {
        if (e instanceof NoVault) return null;
        throw e;
      });
      if (sent) {
        const read = Date.now() - began;
        const { digestPages } = await import("../digestMatcher.js");
        digests = await digestPages(sent);
        held = [];
        version = String(sent[0]!.version ?? current);
        settled = true;
        lastError = null;
        deps.log?.(`[VAULT-REDACTION] digests of ${digests.size} values from ${digests.names.length} secrets, in ${sent.length} page${sent.length === 1 ? "" : "s"}, read in ${(read / 1000).toFixed(1)} s`);
        return true;
      }
      const got = await post(ep.siteUrl, ep.apiToken, "/cli/vault/redaction-values", VALUES_TIMEOUT_MS);
      const next: KnownValue[] = [];
      for (const v of got.values ?? []) {
        if (typeof v?.value === "string" && typeof v?.name === "string") next.push({ value: v.value, name: v.name });
      }
      held = next;
      digests = null;
      version = String(got.version ?? current);
      settled = true;
      lastError = null;
      deps.log?.(`[VAULT-REDACTION] ${next.length} values from ${new Set(next.map((v) => v.name)).size} secrets`);
      return true;
    } catch (e) {
      if (e instanceof Refused) { settled = true; return clear("token refused"); }
      if (e instanceof NoVault) settled = true;
      else lastError = plainError(e);
      deps.log?.(`[VAULT-REDACTION] poll failed, keeping ${digests?.size ?? held.length} values: ${(e as Error)?.message ?? e}`);
      return false;
    }
  };

  const start = (): Promise<boolean> => (inflight = poll().finally(() => { inflight = null; }));

  return {
    values: () => held,
    digests: () => digests,
    settled: () => settled,
    lastError: () => lastError,
    refresh: () => {
      if (!inflight) return start();
      return (queued ??= inflight.then(async (changed) => {
        queued = null;
        // A poll begun since the last one ended also began after these callers asked.
        return (await (inflight ?? start())) || changed;
      }));
    },
  };
}
