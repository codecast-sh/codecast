import { afterEach, expect, test } from "bun:test";
import { resolveConfig } from "vite";
import { getConvexUrl } from "../lib/convexUrl";
import { devSignInPlugin } from "./devSignIn";
import { fixtureEnv, fixtureModePlugin, fixtureRefusal } from "./fixtureMode";
import { mcpProxyPlugin } from "./mcpProxy";

const env = fixtureEnv({ PATH: "/bin", VITE_POSTHOG_KEY: "phc_x", VITE_CONVEX_URL: "https://backend.example", CODECAST_DIR: "/home/someone/.codecast" }, "/repo/packages/web");
/** As vite resolves it for a development server. */
const start = (e: Record<string, string | undefined>, signedIn = false) => (fixtureModePlugin(() => signedIn).configResolved as (c: unknown) => void)({ env: { DEV: true, ...e } });

test("what the launcher sets is let through, whatever the shell held", () => {
  expect(env.PATH).toBe("/bin");
  expect(env.CODECAST_DIR).not.toContain("someone");
  expect(() => start(env)).not.toThrow();
});

test("it does not start when it would reach a real backend", () => {
  expect(() => start({ ...env, VITE_CONVEX_URL: "https://backend.example" })).toThrow("it would reach a real backend (backend.example)");
  // Unset, the app falls back to production.
  expect(() => start({ ...env, VITE_CONVEX_URL: undefined })).toThrow("(convex.codecast.sh)");
  expect(() => start({ ...env, VITE_CONVEX_URL: "https://shots.invalid.example" })).toThrow("real backend");
});

test("an address the app cannot read counts as the production one the app takes instead", () => {
  const was = process.env.VITE_CONVEX_URL;
  try {
    for (const url of ["https:shots.invalid", "shots.invalid", "ws://shots.invalid", "//shots.invalid", "https:/shots.invalid", " https://shots.invalid", ""]) {
      process.env.VITE_CONVEX_URL = url;
      expect([url, getConvexUrl()]).toEqual([url, "https://convex.codecast.sh"]);
      expect(() => start({ ...env, VITE_CONVEX_URL: url })).toThrow("it would reach a real backend (convex.codecast.sh)");
    }
  } finally {
    if (was === undefined) delete process.env.VITE_CONVEX_URL;
    else process.env.VITE_CONVEX_URL = was;
  }
});

test("a shell with NODE_ENV=production still gets a development server from the launcher, and none started by hand", async () => {
  const before = { ...process.env };
  const resolved = async (e: Record<string, string | undefined>) => {
    Object.assign(process.env, e);
    try {
      return (await resolveConfig({ configFile: false, envFile: false, logLevel: "silent", plugins: [fixtureModePlugin(() => false)] }, "serve")).env;
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
      Object.assign(process.env, before);
    }
  };
  expect(await resolved(fixtureEnv({ NODE_ENV: "production" }, "/repo/packages/web"))).toMatchObject({ DEV: true, VITE_DOCS_SHOTS: "1" });
  await expect(resolved({ ...env, NODE_ENV: "production" })).rejects.toThrow("it is not a development server");
});

test("it does not start beside a signed-in cast", () => {
  expect(() => start(env, true)).toThrow("it finds a signed-in cast on this machine");
});

test("it does not start when it would send reports", () => {
  expect(() => start({ ...env, VITE_SENTRY_DSN: "https://k@errors.example/1" })).toThrow("VITE_SENTRY_DSN");
});

test("an ordinary dev server is not its business", () => {
  expect(() => start({ VITE_CONVEX_URL: "https://backend.example" }, true)).not.toThrow();
});

test("fixture mode serves no address that hands out a session, and leaves no secret for one", () => {
  const served = (e: Record<string, string | undefined>) => {
    const paths: string[] = [];
    const httpServer = { once: (event: string) => paths.push(event) };
    const plugin = devSignInPlugin() as any;
    plugin.configResolved({ env: e, server: {} });
    plugin.configureServer({ httpServer, middlewares: { use: (p: string) => paths.push(p) }, config: { logger: { info() {}, warn() {} } } });
    return paths;
  };
  expect(served(env)).toEqual([]);
  // The secret is written once the server listens.
  expect(served({ VITE_CONVEX_URL: "https://backend.example" })).toEqual(["listening", "/__cast/dev-session"]);
});

const was = process.env.VITE_DOCS_SHOTS;
afterEach(() => { if (was === undefined) delete process.env.VITE_DOCS_SHOTS; else process.env.VITE_DOCS_SHOTS = was; });

test("fixture mode forwards nothing to a backend", () => {
  const proxy = () => Object.keys((mcpProxyPlugin() as any).config({}, { mode: "development", command: "serve" }).server?.proxy ?? {});
  process.env.VITE_DOCS_SHOTS = "1";
  expect(proxy()).toEqual([]);
  delete process.env.VITE_DOCS_SHOTS;
  expect(proxy().length).toBeGreaterThan(0);
});
