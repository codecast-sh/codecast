// The daemon's first sight of a checkout with a remote: look for the repo's own
// icon (find.ts) and send the small PNG once, keyed by the normalized remote
// and gated on its hash. A repo with no match sends nothing. Loaded only by
// dynamic import from gitLocation.ts, so the daemon's boot graph never holds it.
//
// The remote itself never leaves the machine: only the key `normalizeGitRemote`
// makes of it is sent (host and path, no sign-in, port or query), and the server
// refuses anything that is not such a key. The hashes the server accepted are
// kept on disk (capped), so a restart does not send every icon again.
//
// An older server that does not know the call answers "could not find public
// function": that parks the reporter for an hour and nothing else notices, as an
// older heartbeat route ignores an inventory field it does not know.

import * as crypto from "node:crypto";
import { normalizeGitRemote } from "@codecast/shared/contracts/gitRemote";
import { rebindingStore, type CachedJsonStore } from "../cachedJsonStore.js";
import { codecastPath } from "../codecastDir.js";
import { isManagedExcludedPath } from "../config/managedPolicy.js";
import { defaultConfigDir, readAuthConfig } from "../config/readAuthConfig.js";
import { isProjectAllowedToSync } from "../syncScope.js";
import { SyncService, isMissingFunctionError } from "../syncService.js";
import { findRepoIcon, type RepoIconFound } from "./find.js";
import { folderIsServedHere } from "../servers/resolve.js";

/** A checkout that held no icon is looked at again after this long. */
const RESCAN_MS = 24 * 60 * 60 * 1000;
/** After the server refused the call, nothing is sent for this long. */
const UNSUPPORTED_PAUSE_MS = 60 * 60 * 1000;
/** Most repos one daemon process reports. */
const MAX_REPOS = 200;

export interface RepoIconSend {
  /** The repo key `normalizeGitRemote` made of the checkout's origin: the only thing of the remote that is sent. */
  repo_key: string;
  hash: string;
  png: string;
}

/** What the server last accepted for a repo, and when. */
export interface SentRecord {
  hash: string;
  at: number;
}
/** The record of what was sent: a store that survives a restart in the daemon, a map in a test. */
export type SentStore = Pick<CachedJsonStore<SentRecord>, "get" | "set" | "delete" | "getAll">;

export interface RepoIconDeps {
  /** Whether a checkout may be reported at all: a folder the person keeps out of codecast never is. */
  allowed(root: string): boolean;
  find(root: string): Promise<RepoIconFound | null>;
  send(payload: RepoIconSend): Promise<void>;
  now(): number;
  /** The accepted hashes per repo key. A function, so a store that follows CODECAST_DIR is asked afresh. */
  sent(): SentStore;
}

export const repoIconHash = (png: Uint8Array): string => crypto.createHash("sha1").update(png).digest("hex").slice(0, 16);

export function createRepoIconReporter(deps: RepoIconDeps) {
  /** The checkouts looked at: when, and the remote key they had. */
  const looked = new Map<string, { key: string; at: number }>();
  let pausedUntil = 0;
  let chain: Promise<void> = Promise.resolve();

  /** Record what the server accepted. At the cap the repo sent longest ago makes room, so a person with more repos keeps the recent ones. */
  function remember(key: string, hash: string): void {
    const store = deps.sent();
    const all = store.getAll();
    const keys = Object.keys(all);
    if (!(key in all)) {
      for (let over = keys.length - MAX_REPOS + 1; over > 0; over--) {
        const oldest = keys.reduce((a, b) => ((all[a]?.at ?? 0) <= (all[b]?.at ?? 0) ? a : b));
        keys.splice(keys.indexOf(oldest), 1);
        store.delete(oldest);
      }
    }
    store.set(key, { hash, at: deps.now() });
  }

  async function run(root: string, key: string): Promise<void> {
    if (deps.now() < pausedUntil) {
      looked.delete(root);
      return;
    }
    if (!deps.allowed(root)) return;
    // Decoding an icon is synchronous work on the daemon's loop: let whatever else is waiting run between two repos.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const found = await deps.find(root);
    if (!found) return;
    const hash = repoIconHash(found.png);
    if (deps.sent().get(key)?.hash === hash) return;
    try {
      await deps.send({ repo_key: key, hash, png: Buffer.from(found.png).toString("base64") });
      remember(key, hash);
    } catch (err) {
      // A server without the call, an expired sign-in or a hiccup: stay quiet and look again later.
      if (isMissingFunctionError(err)) pausedUntil = deps.now() + UNSUPPORTED_PAUSE_MS;
      looked.delete(root);
    }
  }

  return {
    /** A checkout the daemon has met. Returns when the work it started is done (tests wait on it); callers do not. */
    note(root: string, remoteUrl: string | null | undefined): Promise<void> {
      const key = normalizeGitRemote(remoteUrl);
      const before = looked.get(root);
      if (!key || (before && before.key === key && deps.now() - before.at < RESCAN_MS)) return chain;
      if (looked.size >= MAX_REPOS * 4) looked.clear();
      looked.set(root, { key, at: deps.now() });
      chain = chain.then(() => run(root, key)).catch(() => {});
      return chain;
    },
  };
}

/** The record of what the server accepted, in the daemon's state folder; a call builds the accessor one process holds. */
export const newSentStore = () => rebindingStore<SentRecord>(() => codecastPath("repo-icon-sent.json"), {
  keepOnLoad: (_key, record) => typeof record?.hash === "string" && typeof record.at === "number",
  // The file names every repo the person works in, private ones included.
  mode: 0o600,
});

let service: SyncService | null = null;
const reporter = createRepoIconReporter({
  allowed(root) {
    const config = readAuthConfig(defaultConfigDir());
    return !!config?.auth_token && !isManagedExcludedPath(root, config) && isProjectAllowedToSync(root, config) && folderIsServedHere(root);
  },
  find: findRepoIcon,
  async send(payload) {
    const config = readAuthConfig(defaultConfigDir());
    if (!config?.auth_token || !config.convex_url) throw new Error("not signed in");
    service ??= new SyncService({ convexUrl: config.convex_url, authToken: config.auth_token, userId: config.user_id });
    await service.reportRepoIcon(payload);
  },
  now: Date.now,
  sent: newSentStore(),
});

/** The daemon met a checkout: guess its icon and report it, in the background. Never throws. */
export function noteCheckout(root: string, remoteUrl: string | null | undefined): void {
  void reporter.note(root, remoteUrl);
}
