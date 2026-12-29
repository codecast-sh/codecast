import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { DEV_SESSION_HEADER, DEV_SIGN_IN_GLOBAL } from "../../shared/contracts/devSession";
import { AUTH_JWT_STORAGE_KEY } from "./localAuth";

const store = (values: Map<string, string>) => ({ getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) });
const values = new Map<string, string>();
const tab = new Map<string, string>();
const storage = store(values);
const real = { ...(await import("./durableAuthStorage")) };
mock.module("./durableAuthStorage", () => ({ ...real, readDurableAuthValue: async (k: string) => storage.getItem(k), durableAuthStorage: storage }));
const { offerDevSignIn } = await import("./devSignIn");
afterAll(() => void mock.module("./durableAuthStorage", () => real));

const jwtFor = (session: string) => {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part({ aud: "convex", iss: "https://site.test", sub: `u1|${session}` })}.sig`;
};
const minted = (session: string) => ({ token: jwtFor(session), refreshToken: `r-${session}`, session });
const names = ["fetch", "localStorage", "sessionStorage", "location", "window"];
const was = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
let asked: (string | undefined)[] = [];
let answer: object = {};
let reloads = 0;
let page: Record<string, unknown> = {};
beforeEach(() => {
  values.clear();
  tab.clear();
  asked = [];
  reloads = 0;
  page = {};
  set("window", page);
  set("localStorage", storage);
  set("sessionStorage", store(tab));
  set("location", { pathname: "/inbox", reload: () => reloads++ });
  set("fetch", async (_url: string, init: { headers: Record<string, string> }) => {
    expect(init.headers[DEV_SESSION_HEADER]).toBe("secret");
    asked.push(init.headers["x-dev-session"]);
    return Response.json(answer);
  });
});
afterEach(() => {
  for (const [name, own] of was) {
    if (own) Object.defineProperty(globalThis, name, own);
    else delete (globalThis as Record<string, unknown>)[name];
  }
});

type Offer = ((secret: string) => Promise<string | null>) | null;
/** Load the page, and return what it offers. */
async function load(): Promise<Offer> {
  await offerDevSignIn();
  return page[DEV_SIGN_IN_GLOBAL] as Offer;
}
/** What `cast browser open` does: load, call what is offered, load again and expect nothing more to do. */
async function open(): Promise<void> {
  const offer = await load();
  if (!offer) return;
  expect(await offer("secret")).toBeNull();
  expect(await load()).toBeNull();
}

test("an open after the dev server restarted brings a new session, and keeps one the server still holds", async () => {
  answer = minted("s1");
  await open();
  answer = { keep: true };
  await open();
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("s1"));
  answer = minted("s2");
  await open();
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("s2"));
  expect(asked).toEqual([undefined, "s1", "s1"]);
});

test("a plain load asks the server nothing and never reloads", async () => {
  await load();
  answer = minted("s1");
  await open();
  asked = [];
  for (let i = 0; i < 3; i++) await load();
  expect(asked).toEqual([]);
  expect(reloads).toBe(0);
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("s1"));
});

test("a sign-in that is not the dev server's is neither offered for nor replaced", async () => {
  values.set(AUTH_JWT_STORAGE_KEY, jwtFor("by-hand"));
  expect(await load()).toBeNull();

  // The dev server's session was there first, as before `cast app as-user`.
  values.clear();
  answer = minted("s1");
  await open();
  const offer = await load();
  values.set(AUTH_JWT_STORAGE_KEY, jwtFor("as-user"));
  expect(await load()).toBeNull();

  // The sign-in came after the page made its offer.
  asked = [];
  answer = minted("s2");
  expect(await offer!("secret")).toBeNull();
  expect(asked).toEqual([]);
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("as-user"));

  // And while the server was still minting.
  values.clear();
  const signIn = await load();
  set("fetch", async () => { values.set(AUTH_JWT_STORAGE_KEY, jwtFor("by-hand")); return Response.json(answer); });
  expect(await signIn!("secret")).toBeNull();
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("by-hand"));
});
