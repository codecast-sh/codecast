// Closed pictures (`cast image --closed`) as this app holds them. Their address
// opens nothing by itself: the bytes come from a route that checks the reader's
// sign-in, so they are fetched here with it and kept in memory only, never on
// disk, and never for another account. Web and phone share this file.
import { closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { fetchClosedPicture } from "@codecast/shared/contracts/picturePass";

export type ClosedPicture =
  | { state: "loading" }
  | { state: "ready"; url: string }
  /** Not for this person, deleted or never there: the server does not say which. */
  | { state: "refused" }
  | { state: "signed-out" }
  | { state: "failed" };

/** This app's own web origin, where a self-hosted server's closed pictures live. The phone has none. */
export const webOrigin = (): string | null => (typeof window === "undefined" ? null : window.location?.origin ?? null);
/** The token when `src` is a closed picture's address, null for an ordinary picture. */
export const closedPictureOf = (src: string | null | undefined): string | null => closedPictureToken(src, webOrigin());

/** Where someone signed out goes from a picture's box, and comes back from. */
export const signInHref = () => `/login?return_to=${encodeURIComponent(window.location.pathname + window.location.search)}`;

const LOADING: ClosedPicture = { state: "loading" };
export const SIGNED_OUT: ClosedPicture = { state: "signed-out" };

/** Bytes kept for pictures no longer on screen; past it the one unseen longest goes. */
const IDLE_BYTES = 60_000_000;

/** Requests under way at once. The server takes 128 for everyone together, and a page of pictures would ask for all of its own in one go. */
const AT_ONCE = 8;
/** A request without an answer gives its place back after this, so a few that hang never stop the rest. It is not cut off: a slow line still gets its picture. */
const PLACE_MS = 30_000;

type Job = { entry: Entry; run: () => Promise<void> };
type Entry = {
  picture: ClosedPicture; account: string; jwt?: string; size: number; users: number; seen: number; listeners: Set<() => void>;
  /** The request whose answer counts: a newer one, or everyone leaving, takes its place. */
  job?: Job;
  /** The sign-in the server first turned away. */
  deniedJwt?: string;
};
const entries = new Map<string, Entry>();
const waiting: Job[] = [];
let underWay = 0;
let clock = 0;

// Whose sign-in this is. The token itself changes every hour, the account does
// not. One that cannot be read counts as its own account, so nothing is shared.
function accountOf(jwt: string): string {
  try {
    const sub = JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).sub;
    if (typeof sub === "string" && sub) return sub.split("|")[0];
  } catch { /* unreadable */ }
  return jwt;
}

function drop(key: string, entry: Entry): void {
  if (entry.picture.state === "ready" && entry.picture.url.startsWith("blob:")) URL.revokeObjectURL(entry.picture.url);
  entries.delete(key);
}

function trim(account?: string): void {
  const idle = [...entries].filter(([, e]) => !e.users).sort((a, b) => b[1].seen - a[1].seen);
  let bytes = 0;
  for (const [key, e] of idle) {
    bytes += e.size;
    if (bytes > IDLE_BYTES || (account && e.account !== account)) drop(key, e);
  }
}

// The phone has no object URLs an image can draw, so it gets the bytes inline.
async function toUrl(blob: Blob): Promise<string> {
  if (typeof document !== "undefined") return URL.createObjectURL(blob);
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function fetchPicture(server: string, token: string, jwt: string): Promise<{ picture: ClosedPicture; size: number }> {
  try {
    const res = await fetchClosedPicture((url, init) => fetch(url, init), { api: server, site: server, token, signIn: { jwt } });
    if (res.status === 401) return { picture: SIGNED_OUT, size: 0 };
    if (res.status === 404) return { picture: { state: "refused" }, size: 0 };
    if (!res.ok) return { picture: { state: "failed" }, size: 0 };
    const blob = await res.blob();
    return { picture: { state: "ready", url: await toUrl(blob) }, size: blob.size };
  } catch {
    return { picture: { state: "failed" }, size: 0 };
  }
}

const keyOf = (token: string, jwt: string) => `${accountOf(jwt)}:${token}`;

/**
 * What is known of a picture for this sign-in, without asking. While a sign-in
 * is `pending` (useSignInPending) a 401 or a missing token is no answer yet:
 * one that ran out is renewed in a moment, and the picture asked for again.
 */
export function peekClosedPicture(token: string, jwt: string | null, pending: boolean): ClosedPicture {
  const picture = jwt ? entries.get(keyOf(token, jwt))?.picture ?? LOADING : SIGNED_OUT;
  return pending && picture.state === "signed-out" ? LOADING : picture;
}

/**
 * Hold a picture while it is on screen: fetched once for all who show it, and
 * asked again for a new sign-in after a refusal. Returns the release.
 */
export function holdClosedPicture(server: string, token: string, jwt: string, onChange: () => void): () => void {
  const key = keyOf(token, jwt);
  let entry = entries.get(key);
  if (!entry) {
    trim(accountOf(jwt));
    entry = { picture: LOADING, account: accountOf(jwt), size: 0, users: 0, seen: 0, listeners: new Set() };
    entries.set(key, entry);
  }
  const held = entry;
  held.users++;
  held.listeners.add(onChange);
  if (held.jwt !== jwt && held.picture.state !== "ready") load(held, server, token, jwt);
  return () => {
    held.users--;
    held.seen = ++clock;
    held.listeners.delete(onChange);
    // A refusal or a failure is asked again the next time the picture shows.
    if (!held.users && held.picture.state !== "ready") held.jwt = held.job = undefined;
    trim();
  };
}

function load(entry: Entry, server: string, token: string, jwt: string): void {
  entry.jwt = jwt;
  const job: Job = { entry, run: async () => {
    const { picture, size } = await fetchPicture(server, token, jwt);
    // Asked again in the meantime, or everyone left before the answer.
    if (entry.job !== job) {
      if (picture.state === "ready" && picture.url.startsWith("blob:")) URL.revokeObjectURL(picture.url);
      return;
    }
    // A renewed sign-in turned away as well: signing in is not what is missing, so the box offers to try again.
    if (picture.state === "signed-out" && entry.deniedJwt && entry.deniedJwt !== jwt) entry.picture = { state: "failed" };
    else entry.picture = picture;
    if (picture.state === "signed-out") entry.deniedJwt ??= jwt;
    else entry.deniedJwt = undefined;
    entry.size = size;
    for (const tell of [...entry.listeners]) tell();
  } };
  entry.job = job;
  waiting.push(job);
  startWaiting();
}

/** Start what waits, in order, as far as there are places. A picture nobody shows any more, or asked for again since, is passed over. */
function startWaiting(): void {
  while (underWay < AT_ONCE && waiting.length) {
    const job = waiting.shift()!;
    if (job.entry.job !== job) continue;
    underWay++;
    let left = false;
    const leave = () => {
      if (left) return;
      left = true;
      clearTimeout(timer);
      underWay--;
      startWaiting();
    };
    const timer = setTimeout(leave, PLACE_MS);
    void job.run().finally(leave);
  }
}

/** Ask again for a picture that failed to load. */
export function retryClosedPicture(server: string, token: string, jwt: string): void {
  const entry = entries.get(keyOf(token, jwt));
  if (!entry || entry.picture.state === "ready") return;
  entry.picture = LOADING;
  for (const tell of [...entry.listeners]) tell();
  load(entry, server, token, jwt);
}
