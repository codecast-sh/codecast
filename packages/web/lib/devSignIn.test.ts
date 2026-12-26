import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { AUTH_JWT_STORAGE_KEY } from "./localAuth";

const values = new Map<string, string>();
const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), removeItem: (k: string) => void values.delete(k) };
const real = { ...(await import("./durableAuthStorage")) };
mock.module("./durableAuthStorage", () => ({ ...real, readDurableAuthValue: async (k: string) => storage.getItem(k), durableAuthStorage: storage }));
const { signInDevOrigin } = await import("./devSignIn");

const jwtFor = (session: string) => {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "RS256" })}.${part({ aud: "convex", iss: "https://site.test", sub: `u1|${session}` })}.sig`;
};
const was = { fetch: globalThis.fetch, localStorage: globalThis.localStorage, location: globalThis.location };
const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
let asked: (string | undefined)[] = [];
let answer: object = {};
beforeEach(() => {
  values.clear();
  asked = [];
  set("localStorage", storage);
  set("location", { pathname: "/inbox" });
  set("fetch", async (_url: string, init: { headers?: Record<string, string> }) => {
    asked.push(init.headers?.["x-dev-session"]);
    return Response.json(answer);
  });
});
afterEach(() => { for (const [k, v] of Object.entries(was)) set(k, v); });

test("a page whose dev server restarted gets a new session, and keeps one the server still holds", async () => {
  answer = { token: jwtFor("s1"), refreshToken: "r1", session: "s1" };
  await signInDevOrigin();
  answer = { keep: true };
  await signInDevOrigin();
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("s1"));
  answer = { token: jwtFor("s2"), refreshToken: "r2", session: "s2" };
  await signInDevOrigin();
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("s2"));
  expect(asked).toEqual([undefined, "s1", "s1"]);
});

test("a sign-in that is not the dev server's is left alone", async () => {
  answer = { token: jwtFor("s1"), refreshToken: "r1", session: "s1" };
  await signInDevOrigin();
  values.set(AUTH_JWT_STORAGE_KEY, jwtFor("by-hand"));
  await signInDevOrigin();
  expect(values.get(AUTH_JWT_STORAGE_KEY)).toBe(jwtFor("by-hand"));
  expect(asked).toHaveLength(1);
});
