// The web's window onto the disk of the machine a session will run on: the project picker's folders and the
// composer's @ file completion.
//
// The daemon's loopback hook server exposes the /fs routes
// (packages/cli/src/fs/browseHttp.ts). We reach it through the same discovery
// the integrated terminal uses — getTerminalEndpoint — so it answers exactly
// when the viewer is on the machine whose daemon will run the session. Every
// failure (other machine, daemon down, old daemon without the route) collapses
// to "no answer", and the surfaces fall back to what they know without it.
//
// The picker's two listings (folders in a directory, folders by name) have a
// second way in for a session routed at ANOTHER of the person's machines, or
// when no loopback daemon is found: the `browse_folders` daemon command
// (lib/remoteFolders.ts). Which of the two it is gets settled first (isHere),
// so the folders of the machine the person sits at stay on the loopback, and
// nothing else here takes the second way: sessions per folder, the @ file completion, the
// "Sharing" check and folder creation stay on the loopback, because they
// never leave the machine. A remote listing passes the typed path and the folder
// names through the backend for up to a minute. Cached listings are keyed by
// machine, so one machine's folders never answer for another.

import { useWatchEffect } from "../hooks/useWatchEffect";
import { useMemo, useState } from "react";
import type { ConvexReactClient } from "convex/react";
import { getTerminalEndpoint, isOverrideEndpoint, termHttpBase, type TerminalEndpoint } from "./terminal/endpoint";
import { localDeviceIdOf } from "../hooks/useLocalDeviceId";
import { useInboxStore } from "../store/inboxStore";
import { splitDirQuery, type DiskDir, type DiskListing } from "./utils";
import { readBrowseFound, readBrowseListing, type BrowseFoldersArgs } from "@codecast/shared/contracts/browseFolders";
import { askMachine } from "./remoteFolders";

const REQUEST_TIMEOUT_MS = 2_500;
// Keystrokes inside one directory share a listing; a directory that changed
// underneath the picker is picked up on the next open.
const LISTING_TTL_MS = 20_000;
// A miss on discovery must not turn every keystroke into a fresh 10s hunt.
const ENDPOINT_MISS_TTL_MS = 30_000;
const DEBOUNCE_MS = 90;
// Asking another machine goes through the backend: type a little further before it is sent.
const REMOTE_DEBOUNCE_MS = 250;
// The quiet sign that a listing is being asked for shows only when the answer is not instant.
const ASKING_SIGN_MS = 400;

const listings = new Map<string, { at: number; listing: DiskListing }>();
// What each machine said its home is: "~" and a bare folder resolve there, never against another machine's home.
const homes = new Map<string, string>();
// Machines whose loopback endpoint this browser holds, so the one the person sits at: asked there only, after the short debounce.
const loopbackDevices = new Set<string>();
let endpointMissAt = 0;

// The request itself is the probe: a cached endpoint is used as is, and only a
// failed request pays for discovery. Revalidating first cost a /term/sessions
// round trip per listing (a second or more on a busy daemon), long enough that
// the picker settled on its fallback row before the folders arrived.
async function findEndpoint(convex: ConvexReactClient, force: boolean): Promise<TerminalEndpoint | null> {
  if (Date.now() - endpointMissAt < ENDPOINT_MISS_TTL_MS) return null;
  const ep = await getTerminalEndpoint(convex, force ? { force: true } : { trustCache: true }).catch(() => null);
  endpointMissAt = ep ? 0 : Date.now();
  return ep;
}

/** This machine's endpoint, or null when `deviceId` names another one. */
async function endpointFor(convex: ConvexReactClient, deviceId: string | null | undefined, force: boolean): Promise<TerminalEndpoint | null> {
  const ep = await findEndpoint(convex, force);
  // The picker may be routing the session at another machine; that machine's
  // disk is not this one's.
  if (ep && deviceId && ep.deviceId !== deviceId && !isOverrideEndpoint(ep)) return null;
  return ep;
}

/** One request to this machine's daemon, re-discovering the endpoint once when
 *  the cached one no longer answers. Null when the daemon can't be asked. */
async function daemonFetch(
  convex: ConvexReactClient,
  pathAndQuery: string,
  opts: { deviceId?: string | null; timeoutMs?: number; init?: RequestInit } = {},
): Promise<Response | null> {
  for (const force of [false, true]) {
    const ep = await endpointFor(convex, opts.deviceId, force);
    if (!ep) return null;
    try {
      const res = await fetch(`${termHttpBase(ep)}${pathAndQuery}`, {
        ...opts.init,
        headers: { Authorization: `Bearer ${ep.token}`, ...(opts.init?.headers ?? {}) },
        signal: AbortSignal.timeout(opts.timeoutMs ?? REQUEST_TIMEOUT_MS),
      });
      // A refused token or a port another process now holds means the cached
      // endpoint is stale; anything else is the route's own answer.
      if (res.status !== 401 && res.status !== 403) return res;
    } catch (err) {
      if ((err as Error)?.name === "TimeoutError") return null;
    }
  }
  return null;
}

/** The daemon's JSON answer, or `reached: false` when it could not be asked
 *  at all (no endpoint, another machine, no answer in time), which a picker
 *  says apart from an answer that holds nothing. */
async function daemonAsk<T>(convex: ConvexReactClient, pathAndQuery: string, opts?: Parameters<typeof daemonFetch>[2]): Promise<{ reached: boolean; body: T | null }> {
  const res = await daemonFetch(convex, pathAndQuery, opts);
  if (!res) return { reached: false, body: null };
  if (!res.ok) return { reached: true, body: null };
  return { reached: true, body: (await res.json().catch(() => null)) as T | null };
}

async function daemonJson<T>(convex: ConvexReactClient, pathAndQuery: string, opts?: Parameters<typeof daemonFetch>[2]): Promise<T | null> {
  return (await daemonAsk<T>(convex, pathAndQuery, opts)).body;
}

/** Forget every cached listing, home and miss (tests). */
export function resetFsBrowse(): void {
  listings.clear();
  homes.clear();
  loopbackDevices.clear();
  endpointMissAt = 0;
}

function cacheKey(deviceId: string | null | undefined, dir: string, hidden: boolean): string {
  return `${deviceId ?? ""}\0${hidden ? "." : ""}${dir}`;
}

/** A still-fresh cached listing of this machine, synchronously — what lets a directory the
 *  picker has already seen render on the same keystroke. */
function peekDirListing(deviceId: string | null | undefined, dir: string, hidden: boolean): DiskListing | null {
  const hit = listings.get(cacheKey(deviceId, dir, hidden));
  return hit && Date.now() - hit.at < LISTING_TTL_MS ? hit.listing : null;
}

type Asked<T> = { reached: boolean; body: T | null };

/** Whether `deviceId` is already known to be the machine this browser runs on. */
function knownHere(deviceId: string): boolean {
  return loopbackDevices.has(deviceId) || localDeviceIdOf(useInboxStore.getState()) === deviceId;
}

/**
 * Whether `deviceId` is the machine this browser runs on, settled before a folder's name may leave it. The endpoint says
 * so by itself, without waiting for a listing: one is only ever held for a daemon that answered on the loopback. The
 * first look is waited out, however long it takes. After a look that found no daemon here, the machine is asked through
 * the backend at once, and the look is repeated beside it for the next ask.
 */
async function isHere(convex: ConvexReactClient, deviceId: string): Promise<boolean> {
  if (knownHere(deviceId)) return true;
  if (localDeviceIdOf(useInboxStore.getState())) return false;
  const missedBefore = endpointMissAt > 0;
  const look = findEndpoint(convex, false).then((ep) => {
    const here = !!ep && (ep.deviceId === deviceId || isOverrideEndpoint(ep));
    if (here) loopbackDevices.add(deviceId);
    return here;
  });
  return missedBefore ? knownHere(deviceId) : look;
}

/**
 * One listing of one machine: over the loopback when it is the machine the browser runs on, and only there, however slow
 * its daemon is; through the backend when it is another. `wanted` turns false when a newer text took over, which stops the wait.
 */
async function askDevice<T>(
  convex: ConvexReactClient,
  deviceId: string | null | undefined,
  pathAndQuery: string,
  request: BrowseFoldersArgs,
  read: (raw: string) => T | null,
  wanted: () => boolean,
): Promise<Asked<T>> {
  if (!deviceId || (await isHere(convex, deviceId))) return daemonAsk<T>(convex, pathAndQuery, { deviceId });
  const answer = await askMachine(convex, deviceId, request, wanted);
  if (answer.kind === "none") return { reached: false, body: null };
  return { reached: true, body: answer.kind === "answer" ? read(answer.raw) : null };
}

/** Another machine's listing, which can only be read: nothing here can create a folder there. */
function readRemoteListing(raw: string): DiskListing | null {
  const listing = readBrowseListing(raw);
  return listing && { ...listing, readOnly: true };
}

/** Directories inside `dir` on this machine; `reached` is false when its
 *  daemon can't be asked. */
async function fetchDirListing(
  convex: ConvexReactClient,
  dir: string,
  hidden: boolean,
  deviceId: string | null | undefined,
  wanted: () => boolean,
): Promise<{ reached: boolean; listing: DiskListing | null }> {
  const cached = peekDirListing(deviceId, dir, hidden);
  if (cached) return { reached: true, listing: cached };
  const { reached, body: listing } = await askDevice<DiskListing>(
    convex,
    deviceId,
    `/fs/dirs?path=${encodeURIComponent(dir)}${hidden ? "&hidden=1" : ""}`,
    { op: "dirs", folder: dir, ...(hidden ? { hidden: true as const } : {}) },
    readRemoteListing,
    wanted,
  );
  if (listing) {
    const entry = { at: Date.now(), listing };
    // Under the folder it really is too: "~" asked once is not asked again when the machine's home is known.
    for (const at of new Set([dir, listing.path])) listings.set(cacheKey(deviceId, at, hidden), entry);
    if (deviceId) homes.set(deviceId, listing.home);
  }
  return { reached, listing };
}

/** One folder's sessions on this machine (packages/cli/src/fs/localSessions.ts). */
export type LocalFolder = {
  path: string;
  repository?: string;
  sessions: number;
  claude: number;
  codex: number;
  synced: number;
  first: number;
  last: number;
  /** Each session's last activity, newest first. */
  times: number[];
  git: boolean;
  exists: boolean;
};

/**
 * Sessions per folder on the machine the browser runs on, synced or not.
 * Null when that machine's daemon can't be asked (another machine, daemon
 * down, an older daemon without the route). Stays on the loopback: the list of
 * folders that did not sync never reaches the server.
 */
export async function fetchLocalSessions(convex: ConvexReactClient): Promise<LocalFolder[] | null> {
  const body = await daemonJson<{ folders: LocalFolder[] }>(convex, "/fs/sessions", { timeoutMs: 30_000 });
  return body?.folders ?? null;
}

/**
 * Which of `paths` are directories on the machine the browser runs on, with
 * that machine's home. Null when its daemon can't be asked.
 */
export async function fetchPathsExist(convex: ConvexReactClient, paths: string[]): Promise<{ home: string; exists: Record<string, boolean> } | null> {
  if (paths.length === 0) return null;
  const q = paths.slice(0, 300).map((p) => `p=${encodeURIComponent(p)}`).join("&");
  return daemonJson(convex, `/fs/exists?${q}`, { timeoutMs: REQUEST_TIMEOUT_MS * 2 });
}

/** Create a project folder (the daemon also `git init`s it). Resolves to the
 *  absolute path; throws when the daemon can't be reached or refuses. */
export async function createProjectFolder(
  convex: ConvexReactClient,
  path: string,
  deviceId?: string | null,
): Promise<string> {
  const res = await daemonFetch(convex, "/fs/mkdir", {
    deviceId,
    timeoutMs: 10_000,
    init: { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) },
  });
  if (!res) throw new Error("This machine's daemon isn't reachable, so the folder can't be created here");
  if (!res.ok) throw new Error(`Couldn't create ${path}`);
  const made = (await res.json()) as { path: string };
  // The parent's cached listing no longer knows about the new folder.
  for (const key of [...listings.keys()]) {
    if (made.path.startsWith(key.slice(key.indexOf("\0") + 1).replace(/^\./, "") + "/")) listings.delete(key);
  }
  return made.path;
}

/** The debounce for a machine: the loopback's, unless it is not known to be this one. */
function debounceFor(deviceId: string | null | undefined): number {
  return deviceId && !knownHere(deviceId) ? REMOTE_DEBOUNCE_MS : DEBOUNCE_MS;
}

/** True once a listing or search has been in flight past ASKING_SIGN_MS: the picker's quiet "asking" sign. */
function useAskingSign(inFlight: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useWatchEffect(() => {
    if (!inFlight) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), ASKING_SIGN_MS);
    return () => clearTimeout(timer);
  }, [inFlight]);
  return inFlight && slow;
}

/**
 * The disk listing behind a picker query: the folders inside the directory the
 * query browses (see splitDirQuery), debounced per keystroke. Also hands back
 * the machine's real home once known, which callers should prefer over the
 * inferred one so "~" resolves where the session will actually cd,
 * `unreachable` while the last ask found no machine to answer it, and `asking`
 * while an answer is slow in coming. With a `deviceId` the listing is that
 * machine's: its own home resolves "~", its listings are cached apart, and a
 * machine other than the one on the loopback is asked through the backend.
 */
export function useDirListing(
  convex: ConvexReactClient,
  query: string,
  home: string | undefined,
  base: string | undefined,
  opts: { enabled: boolean; deviceId?: string | null },
): { listing: DiskListing | null; home: string | undefined; unreachable?: true; asking?: true } {
  const deviceId = opts.deviceId ?? null;
  // Another machine's "~" is its own: until it has said what its home is, the text goes as typed and its daemon expands it.
  const knownHome = deviceId ? homes.get(deviceId) : undefined;
  const useHome = deviceId ? knownHome : home;
  // The base a bare name resolves under comes from the caller's recents, which can be another machine's: outside this one's home it names nothing here.
  const useBase = knownHome && !knownHere(deviceId!) && base !== knownHome && !base?.startsWith(`${knownHome}/`) ? undefined : base;
  const split = useMemo(() => (opts.enabled ? splitDirQuery(query, useHome, useBase) : undefined), [opts.enabled, query, useHome, useBase]);
  const dir = split?.dir;
  const hidden = split?.hidden ?? false;
  const [state, setState] = useState<{ device: string | null; listing: DiskListing | null; home: string | undefined; failed?: string; unreachable?: true }>({
    device: deviceId,
    listing: null,
    home: undefined,
  });
  const [pending, setPending] = useState(false);
  // A directory whose listing failed (daemon busy, endpoint stale) is asked
  // again on the next keystroke; one that answered is not asked again while
  // the text stays inside it.
  const mine = state.device === deviceId;
  const retry = mine && state.failed === dir ? query : "";

  useWatchEffect(() => {
    if (!dir) {
      setState((s) => (s.listing ? { ...s, listing: null } : s));
      return;
    }
    // Already known → paint now; the debounce only guards the network.
    const cached = peekDirListing(deviceId, dir, hidden);
    if (cached) {
      setState((s) => (s.listing === cached && s.device === deviceId ? s : { device: deviceId, listing: cached, home: cached.home }));
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      setPending(true);
      void fetchDirListing(convex, dir, hidden, deviceId, () => live).then(({ reached, listing }) => {
        if (!live) return;
        setPending(false);
        setState((s) => ({ device: deviceId, listing, home: listing?.home ?? (s.device === deviceId ? s.home : undefined), failed: listing ? undefined : dir, ...(reached ? {} : { unreachable: true as const }) }));
      });
    }, debounceFor(deviceId));
    return () => {
      live = false;
      clearTimeout(timer);
      setPending(false);
    };
  }, [convex, dir, hidden, deviceId, retry]);

  const asking = useAskingSign(pending && !!deviceId);
  // One machine's listing never answers for another: a machine switch shows nothing until the new one has.
  const out = mine ? state : { device: deviceId, listing: null, home: undefined };
  return { listing: out.listing, home: out.home, ...("unreachable" in out && out.unreachable ? { unreachable: true as const } : {}), ...(asking ? { asking: true as const } : {}) };
}

/**
 * Folders anywhere under home whose name holds `name` (the daemon's /fs/find):
 * what lets a bare name reach a project that is neither a recent nor beside
 * the current folder. `query` is the text the answer is for, so it trails the
 * typed text while a search is in flight (`""` before the first answer). A
 * daemon that can't answer (an older one 404s) answers no folders with
 * `unavailable` set, which callers show apart from "nothing found". Null
 * when no search runs: disabled, or no name. With a `deviceId` the search is
 * that machine's, asked through the backend when it is not the one on the loopback.
 */
/** One search's answer. `unavailable`: the daemon could not search (an older
 *  one without /fs/find, or none reachable), which is not "nothing found";
 *  `unreachable`: no daemon could be asked at all; `asking`: the answer is slow in coming. */
export type DirSearch = { query: string; dirs: DiskDir[]; unavailable?: true; unreachable?: true; asking?: true };

export function useDirSearch(
  convex: ConvexReactClient,
  name: string | null,
  opts: { enabled: boolean; deviceId?: string | null },
): DirSearch | null {
  const deviceId = opts.deviceId ?? null;
  const [found, setFound] = useState<{ device: string | null; search: DirSearch } | null>(null);
  const [pending, setPending] = useState(false);
  const q = opts.enabled && name ? name.trim() : "";

  useWatchEffect(() => {
    if (!q) return;
    let live = true;
    const timer = setTimeout(() => {
      setPending(true);
      void askDevice<{ home?: string; dirs: DiskDir[] }>(convex, deviceId, `/fs/find?q=${encodeURIComponent(q)}`, { op: "find", q }, readBrowseFound, () => live).then(({ reached, body }) => {
        if (!live) return;
        setPending(false);
        if (body?.home && deviceId) homes.set(deviceId, body.home);
        setFound({ device: deviceId, search: body ? { query: q, dirs: body.dirs } : { query: q, dirs: [], unavailable: true, ...(reached ? {} : { unreachable: true as const }) } });
      });
    }, debounceFor(deviceId));
    return () => {
      live = false;
      clearTimeout(timer);
      setPending(false);
    };
  }, [convex, q, deviceId]);

  const asking = useAskingSign(pending && !!deviceId);
  if (!q) return null;
  // One machine's answer never stands for another's.
  const mine = found?.device === deviceId ? found.search : { query: "", dirs: [] };
  return asking ? { ...mine, asking: true } : mine;
}

export type FileMatches = { root: string; query: string; files: string[] };

const FILES_TTL_MS = 15_000;
const fileMatches = new Map<string, { at: number; matches: FileMatches }>();

/**
 * Files in the project at `root` (on this machine) that match `query`, best
 * first, as paths relative to `root`: the composer's @ file completion. Null
 * until the daemon answers, and whenever it can't be asked. A previous
 * answer stays up while the next one is in flight, so the list narrows
 * instead of flickering.
 */
export function useFileSearch(
  convex: ConvexReactClient,
  root: string | null | undefined,
  query: string | null,
): FileMatches | null {
  const [matches, setMatches] = useState<FileMatches | null>(null);
  const enabled = !!root && query !== null;

  useWatchEffect(() => {
    if (!enabled) {
      setMatches(null);
      return;
    }
    const key = `${root}\0${query}`;
    const hit = fileMatches.get(key);
    if (hit && Date.now() - hit.at < FILES_TTL_MS) {
      setMatches(hit.matches);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void daemonJson<{ exists: boolean; files: string[] }>(
        convex,
        `/fs/files?root=${encodeURIComponent(root!)}&q=${encodeURIComponent(query!)}`,
      ).then((body) => {
        if (!body || !live) return;
        const next = { root: root!, query: query!, files: body.files };
        if (fileMatches.size > 200) fileMatches.clear();
        fileMatches.set(key, { at: Date.now(), matches: next });
        setMatches(next);
      });
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [convex, enabled, root, query]);

  return enabled && matches?.root === root ? matches : null;
}
