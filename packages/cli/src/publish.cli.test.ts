// `cast publish` run as a real process against a fake server. `ls --all`
// follows the cursor to the end and says so, or prints no pages and fails;
// `set --password-stdin` sends the password it is piped.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

type Answer = { status?: number; body: unknown };
let home: string;
let server: http.Server;
let seen: any[] = [];
let managed: any[] = [];
let asked: any[] = [];
let answer: (body: any) => Answer;

const row = (i: number) => ({
  slug: `slug-${i}`, title: `Page ${i}`, version: 1, kind: "html", owner: "ada@acme.dev", gate: i % 2 ? "password" : "none",
  views: i, created_at: i, updated_at: i, url: `https://codecast.sh/a/slug-${i}`,
});
/** 450 pages, oldest first, 200 a request. */
const paged = (body: any): Answer => {
  const from = Number(body.cursor ?? 0);
  return { body: { artifacts: Array.from({ length: Math.min(200, 450 - from) }, (_, i) => row(from + i)), next_cursor: from + 200 < 450 ? String(from + 200) : null } };
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/cli/artifacts/manage") {
        managed.push(JSON.parse(text));
        return res.end(JSON.stringify({ access: { has_password: true } }));
      }
      if (req.url === "/cli/artifacts/audience") {
        const body = JSON.parse(text);
        asked.push(body);
        const skip = body.slug === "locked1" ? "own_lock" : body.slug === "gone99" ? "not_found" : null;
        if (body.slug === "empty1") return res.end("");
        if (body.slug === "broken") return res.end(JSON.stringify({ error: "Uncaught Error: the server gave up" }));
        return res.end(JSON.stringify({ slug: body.slug, title: `Page ${body.slug}`, gate: "none", teams: ["Studio"], last_viewed_at: body.slug === "warm11" ? Date.now() : 1, result: skip ?? (body.dry_run ? "would_close" : body.audience === "team" ? "closed" : "opened") }));
      }
      if (req.url !== "/cli/artifacts/list") return res.end("{}");
      const body = JSON.parse(text);
      seen.push(body);
      const { status = 200, body: out } = answer(body);
      res.statusCode = status;
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-ls-all-"));
  const dir = path.join(home, ".codecast");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    auth_token: "test-token", convex_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  }));
});
beforeEach(() => { seen = []; answer = paged; });
afterAll(() => {
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const castLs = (...flags: string[]) => castPublish(["ls", ...flags]);

function castPublish(args: string[], stdin?: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dir, "main.ts"), "publish", ...args], {
      env: { ...process.env, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin.end(stdin);
    let out = "", err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("--all --json holds every page once, newest first, and says it is complete", async () => {
  const { code, out } = await castLs("--all", "--json");
  const got = JSON.parse(out);
  expect(code).toBe(0);
  expect([got.complete, got.count, got.artifacts.length]).toEqual([true, 450, 450]);
  expect(got.artifacts.map((r: any) => r.slug)).toEqual(Array.from({ length: 450 }, (_, i) => `slug-${449 - i}`));
  expect(seen.map((b) => b.cursor)).toEqual([undefined, "200", "400"]);
  expect(seen.some((b) => "manage_urls" in b)).toBe(false);
}, 30_000);

test("--manage-urls asks for the links; the table ends by saying it is complete", async () => {
  const { out } = await castLs("--all", "--manage-urls");
  expect(seen.every((b) => b.manage_urls === true)).toBe(true);
  expect(out).toContain("complete: all 450 of your published pages");
  expect(out).not.toContain("CMTS");
}, 30_000);

const failures: Record<string, () => Answer> = {
  "a request that fails": () => ({ status: 500, body: { error: "Internal error" } }),
  "an answer that does not say whether more follow": () => ({ body: { artifacts: [row(200)] } }),
  "a cursor that does not move": () => ({ body: { artifacts: [row(200)], next_cursor: "200" } }),
};
for (const [name, second] of Object.entries(failures)) {
  test(`${name} halfway: no pages, complete false, exit 1`, async () => {
    answer = (body) => (body.cursor ? second() : paged(body));
    const { code, out, err } = await castLs("--all", "--json");
    expect(code).toBe(1);
    const got = JSON.parse(out);
    expect(got.complete).toBe(false);
    expect(got.artifacts).toBeUndefined();
    expect(err).toContain("Could not list every page");
    expect((await castLs("--all")).out).toBe("");
  }, 30_000);
}

test("a server older than the CLI is named, and the plain list says on stderr that it is cut off", async () => {
  answer = (body) => body.all
    ? { status: 500, body: { error: "ArgumentValidationError: Object contains extra field `all` that is not in the validator." } }
    : { body: { artifacts: [row(1)], truncated: true } };
  const { err } = await castLs("--all");
  expect(err).toContain("this server is older than the CLI");
  expect(err).not.toContain("again");
  const plain = await castLs("--json");
  expect(JSON.parse(plain.out).truncated).toBe(true);
  expect(plain.err).toContain("cast publish ls --all lists every page");
}, 30_000);

test("set --password-stdin sends the piped password without its newline, and an empty pipe changes nothing", async () => {
  answer = () => ({ body: { artifacts: [{ ...row(1), manage_url: "https://codecast.sh/a/slug-1#o=owner-key" }], matched: 1 } });
  managed = [];
  expect((await castPublish(["set", "slug-1", "--password-stdin"], "open sesame\n")).code).toBe(0);
  expect(managed).toMatchObject([{ slug: "slug-1", set: { password: "open sesame" } }]);
  const empty = await castPublish(["set", "slug-1", "--password-stdin"], "");
  expect([empty.code, managed.length]).toEqual([1, 1]);
  expect(empty.err).toContain("stdin was empty");
}, 30_000);

const sent = () => asked.map(({ slug, audience, dry_run }) => [slug, audience, !!dry_run]).sort();

test("set --team closes one page; --dry-run is passed on and says nothing was changed; no other flag goes with it", async () => {
  asked = [];
  const one = await castPublish(["set", "warm11", "--team"], "");
  expect([one.code, sent()]).toEqual([0, [["warm11", "team", false]]]);
  expect(one.out).toContain("closed");
  expect(one.err).toContain("Not looked for");
  asked = [];
  const dry = await castPublish(["set", "https://codecast.sh/a/plain1", "--team", "--dry-run"], "");
  expect([dry.code, sent()]).toEqual([0, [["plain1", "team", true]]]);
  expect(dry.err).toContain("nothing was changed");
  asked = [];
  for (const flags of [["--team", "--public"], ["--team", "--no-password"], ["--team", "--title", "New"], ["plain2", "--team"], ["--team", "--task", "ct-1"], ["--team", "--new"]]) expect((await castPublish(["set", "plain1", ...flags], "")).code).toBe(1);
  managed = [];
  for (const args of [["set", "plain1", "--public", "--dry-run"], ["set", "plain1", "--dry-run", "--no-comments"], [__filename, "--team"], [__filename, "--dry-run"]]) {
    const { code, err } = await castPublish(args, "");
    expect([code, err.includes("Nothing was changed")]).toEqual([1, true]);
  }
  expect([asked, managed]).toEqual([[], []]);
}, 60_000);

const rows = (out: string) => out.trim().split("\n").map((l) => JSON.parse(l)).sort((a, b) => a.slug.localeCompare(b.slug));

test("set - takes a list; one failure stops nothing and fails the run; its --json undoes what it closed and names what it can't tell", async () => {
  asked = [];
  const run = await castPublish(["set", "-", "--team", "--json"], "plain1\n\nhttps://codecast.sh/a/plain2\nlocked1\nbroken\nplain1\n");
  expect(run.code).toBe(1);
  const got = rows(run.out);
  expect(got.map((p: any) => [p.slug, p.result])).toEqual([["broken", "failed"], ["locked1", "own_lock"], ["plain1", "closed"], ["plain2", "closed"]]);
  expect(got[0].error).toContain("the server gave up");
  asked = [];
  const undo = await castPublish(["set", "-", "--public"], run.out);
  expect(sent()).toEqual([["plain1", "public", false], ["plain2", "public", false]]);
  expect([undo.code, /Not opened.*broken/.test(undo.err)]).toEqual([1, true]);
}, 60_000);

test("an empty answer is a failed row, and the rest of the list goes on", async () => {
  asked = [];
  const run = await castPublish(["set", "-", "--team", "--json"], "empty1\nplain1\nplain2\nplain3\nplain4\nplain5\n");
  expect([run.code, asked.length]).toEqual([1, 6]);
  expect(rows(run.out).map((r: any) => r.result)).toEqual(["failed", "closed", "closed", "closed", "closed", "closed"]);
  const dry = await castPublish(["set", "-", "--team", "--dry-run", "--json"], "empty1\n");
  expect(rows(dry.out)[0].error).not.toContain("changed");
}, 60_000);

test("each row is out before the run ends, and the dry run before it undoes a run that was cut off", async () => {
  asked = [];
  const dry = await castPublish(["set", "-", "--team", "--dry-run", "--json"], "plain1\nlocked1\n");
  expect(rows(dry.out).map((r: any) => r.result)).toEqual(["own_lock", "would_close"]);
  asked = [];
  expect((await castPublish(["set", "-", "--public"], dry.out)).code).toBe(0);
  expect(sent()).toEqual([["plain1", "public", false]]);
}, 60_000);
