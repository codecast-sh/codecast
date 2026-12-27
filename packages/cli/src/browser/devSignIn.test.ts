import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { devSessionFile } from "@codecast/shared/contracts/devSession";
import { devSessionSecret, signInBudgetMs, signInDevPage, signInPage } from "./devSignIn.js";
import { typedUrl } from "./url.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dev-sign-in-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const record = (port: number, pid: number) => {
  fs.mkdirSync(path.join(dir, "dev-session"), { recursive: true });
  fs.writeFileSync(devSessionFile(dir, port), JSON.stringify({ pid, secret: "invented" }));
};

test("only a running dev server on this machine has a secret to pass on", () => {
  record(3207, process.pid);
  record(3208, 2 ** 30);
  expect(devSessionSecret("http://localhost:3207/inbox", dir)).toBe("invented");
  expect(devSessionSecret("http://127.0.0.1:3207", dir)).toBe("invented");
  record(3201, process.pid);
  expect(devSessionSecret("https://local.1.codecast.sh/inbox", dir)).toBe("invented");
  expect(devSessionSecret("https://local.codecast.sh/inbox", dir)).toBeNull();
  expect(devSessionSecret("http://localhost:3208", dir)).toBeNull();
  expect(devSessionSecret("http://localhost:3209", dir)).toBeNull();
  expect(devSessionSecret("http://example.com:3207", dir)).toBeNull();
  expect(devSessionSecret("https://codecast.sh", dir)).toBeNull();
});

/** A page whose app boots on the second look, then answers as `signIn` says. */
function page(origin: string, signIn: (secret: string) => string | null, startsSignedOut = true) {
  let looks = 0;
  let state = startsSignedOut ? "signed-out" : "ready";
  const sent: string[] = [];
  const conn = {
    send: async (_method: string, params: { expression: string }) => {
      const js = params.expression;
      sent.push(js);
      const value = (v: unknown) => ({ result: { type: typeof v, value: v } });
      if (js.includes("location.reload()")) { looks = 0; state = "ready"; return value(null); }
      const call = /__castDevSignIn\("([^"]+)"\)/.exec(js);
      if (call) return value(signIn(call[1]!));
      if (!js.includes(JSON.stringify(origin))) return value("elsewhere");
      return value(looks++ === 0 ? "wait" : state);
    },
  };
  return { conn: conn as never, sent };
}

test("a signed-out page is given the secret, reloaded, and waited for", async () => {
  const seen: string[] = [];
  const { conn, sent } = page("http://localhost:3207", (s) => (seen.push(s), null));
  expect(await signInPage(conn, "s", "http://localhost:3207", "invented", 5000)).toContain("signed in");
  expect(seen).toEqual(["invented"]);
  expect(sent.filter((js) => js.includes("location.reload()")).length).toBe(1);
});

test("a page already signed in, or on another origin, never sees the secret", async () => {
  for (const [origin, signedOut] of [["http://localhost:3207", false], ["http://localhost:9999", true]] as const) {
    const { conn, sent } = page(origin, () => null, signedOut);
    expect(await signInPage(conn, "s", "http://localhost:3207", "invented", 5000)).toBeNull();
    expect(sent.join()).not.toContain("invented");
  }
});

test("a server that refuses says why, without a reload", async () => {
  const { conn, sent } = page("http://localhost:3207", () => "no admin key");
  expect(await signInPage(conn, "s", "http://localhost:3207", "invented", 5000)).toBe("signed out: no admin key");
  expect(sent.join()).not.toContain("reload");
});

test("a page that never says gets a short wait, not the whole budget", async () => {
  const conn = { send: async () => ({ result: { type: "string", value: "wait" } }) };
  const from = Date.now();
  expect(await signInPage(conn as never, "s", "http://localhost:3207", "invented", 60_000, 300)).toContain("did not say");
  expect(Date.now() - from).toBeLessThan(5000);
});

test("every wait together stays in the budget when the page does not come back", async () => {
  const { conn } = page("http://localhost:3207", () => null);
  const send = (conn as unknown as { send: (m: string, p: { expression: string }) => Promise<unknown> }).send;
  let reloaded = false;
  const stuck = { send: async (m: string, p: { expression: string }) => {
    if (p.expression.includes("location.reload()")) reloaded = true;
    return reloaded ? { result: { type: "string", value: "wait" } } : send(m, p);
  } };
  const from = Date.now();
  expect(await signInPage(stuck as never, "s", "http://localhost:3207", "invented", 1000)).toContain("did not come back");
  expect(Date.now() - from).toBeLessThan(5000);
});

test("the budget leaves the command time to finish, and is nothing when the command is nearly out", () => {
  expect(signInBudgetMs(90_000)).toBe(45_000);
  expect(signInBudgetMs(40_000)).toBe(25_000);
  expect(signInBudgetMs(10_000)).toBe(0);
});

test("an address typed without a scheme is signed in on the origin the open goes to", () => {
  record(3201, process.pid);
  record(3207, process.pid);
  for (const typed of ["localhost:3207", "localhost:3207/inbox", "127.0.0.1:3207?a=1", "http://localhost:3207"]) expect(devSessionSecret(typedUrl(typed), dir)).toBe("invented");
  expect(devSessionSecret(typedUrl("local.1.codecast.sh/inbox"), dir)).toBe("invented");
  // One rule: neither side spells out its own.
  for (const f of ["devSignIn.ts", "cliEngine.ts"]) expect(fs.readFileSync(path.join(import.meta.dir, f), "utf8")).not.toMatch(/: `https?:\/\/\$\{/);
});

test("a page that is open stays open when the connection to sign it in fails, and the line says both", async () => {
  record(3207, process.pid);
  const before = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
  const said: string[] = [];
  const open = (connect: () => Promise<never>) => signInDevPage({ session: "s" } as never, ["http://localhost:3207/inbox"], (line) => said.push(line), connect);
  try {
    await open(async () => { throw new Error("connection refused"); });
    await open(async () => ({ error: "this session has no tab" }) as never);
  } finally {
    if (before === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = before;
  }
  expect(said).toEqual(["connection refused", "this session has no tab"].map((why) => `the page is open, but signing in to it failed: ${why}`));
});
