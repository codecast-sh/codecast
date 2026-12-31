// `cast dev` and the project's [vault]: a read Ask first holds stops before any server starts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NEEDS_APPROVAL_EXIT } from "../secrets/approval.js";
import { fixtureStart, ownFixtureOnly, vaultEnv } from "./devCli.js";

const realFetch = globalThis.fetch;
const realExit = process.exit;
const realError = console.error;
const realConfigDir = process.env.CODECAST_DIR;
let errors: string[];

beforeEach(() => {
  errors = [];
  console.error = (line: string) => void errors.push(line);
  process.exit = ((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit;
  process.env.CODECAST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "dev-vault-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.exit = realExit;
  console.error = realError;
  if (realConfigDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = realConfigDir;
});

const deps = { getCliEndpoint: () => ({ siteUrl: "https://backend.test", apiToken: "t" }), detectCurrentSessionId: () => "jx7abc" };

test("an Ask first hold on an optional [vault] line stops cast dev with the decision, instead of starting without the secrets", async () => {
  const held = { needs_approval: { decision: "sd-9", secret: "staging-db" }, approvals: [{ decision: "sd-9", secret: "staging-db" }], message: "m" };
  globalThis.fetch = (async (url: string) =>
    Response.json(new URL(url).pathname === "/cli/vault/list" ? [{ name: "staging-db", kind: "key", status: "ready", short_id: "sec-3" }] : held)) as unknown as typeof fetch;
  const said: string[] = [];
  const env = vaultEnv(deps, { DATABASE_URL: { secret: "staging-db", required: false } }, (l) => said.push(l))!;
  await expect(env()).rejects.toThrow(`exit ${NEEDS_APPROVAL_EXIT}`);
  expect(errors.join("\n")).toContain("sd-9");
  expect(said).toEqual([]);
});

test("a mapped login with no password is a gap: an optional line starts without it and says so, a required one stops cast dev", async () => {
  globalThis.fetch = (async (url: string) =>
    Response.json(new URL(url).pathname === "/cli/vault/list"
      ? [{ name: "db-login", kind: "login", status: "ready", short_id: "sec-3" }]
      : { secrets: [{ id: "x", short_id: "sec-3", name: "db-login", kind: "login", payload: { username: "ci" } }] })) as unknown as typeof fetch;
  const said: string[] = [];
  expect(await vaultEnv(deps, { DATABASE_PASSWORD: { secret: "db-login", required: false } }, (l) => said.push(l))!()).toEqual({});
  expect(said).toEqual(["DATABASE_PASSWORD: db-login is a login with no password: store one with cast vault rotate db-login. Starting without it"]);
  await expect(vaultEnv(deps, { DATABASE_PASSWORD: { secret: "db-login", required: true } }, () => {})!()).rejects.toThrow("required in [vault]: DATABASE_PASSWORD: db-login is a login with no password");
});

describe("cast dev --fixture", () => {
  function app(scripts: Record<string, string>): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dev-fixture-"));
    fs.mkdirSync(path.join(root, "packages/web"), { recursive: true });
    fs.writeFileSync(path.join(root, "bun.lock"), "");
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.writeFileSync(path.join(root, "packages/web/vite.config.ts"), "");
    fs.writeFileSync(path.join(root, "packages/web/package.json"), JSON.stringify({ scripts }));
    return root;
  }

  test("starts the web app's dev:fixture script alone, with none of the project's secrets", () => {
    const root = app({ dev: "vite", "dev:fixture": "vite" });
    fs.mkdirSync(path.join(root, ".codecast"));
    fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), '[vault]\nDATABASE_URL = "staging-db"\n');
    const { service, manifest } = fixtureStart(root, []);
    expect(service.spec.start).toBe('cd packages/web && bun run dev:fixture --port "$PORT_FIXTURE"');
    expect(manifest.vault).toBeUndefined();
    expect(service.fixture).toBe(true);
  });

  test("with no such script it stops, and never offers the ordinary dev server instead", () => {
    expect(() => fixtureStart(app({ dev: "vite" }), [])).toThrow("this project has no test copy");
  });

  test("takes no service name", () => {
    expect(() => fixtureStart(app({ dev: "vite", "dev:fixture": "vite" }), ["web"])).toThrow("takes no service name (got web)");
  });

  test("a server someone else started on its port never passes for the test copy", () => {
    expect(ownFixtureOnly({ name: "web-fixture", state: "external", port: 3600, url: "http://localhost:3600" }).state).toBe("failed");
  });
});
