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
let looked: any[] = [];
/** What the look for pages another decision shows answers. */
const nothingShown = (): Answer => ({ body: { shown: [], next: null } });
let look: (body: any) => Answer = nothingShown;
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
        if ((body.slug === "many21" || (body.slug === "late21" && !body.dry_run)) && body.from_list && body.audience === "team") return res.end(JSON.stringify({ slug: body.slug, result: "not_known", note: "This page was not closed. Close pages one by one by name." }));
        if (body.slug === "empty1") return res.end("");
        if (body.slug === "broken" || (body.slug === "latebroken" && !body.dry_run)) return res.end(JSON.stringify({ error: "Uncaught Error: the server gave up" }));
        return res.end(JSON.stringify({ slug: body.slug, title: `Page ${body.slug}`, gate: "none", teams: ["Studio"], ...(body.slug === "many21" ? { older_decisions: 1 } : {}), last_viewed_at: body.slug === "warm11" ? Date.now() : 1, result: skip ?? (body.dry_run ? "would_close" : body.audience === "team" ? "closed" : "opened") }));
      }
      if (req.url === "/cli/artifacts/shown") {
        looked.push({ ...JSON.parse(text), closed_so_far: asked.filter((b) => !b.dry_run).length });
        const { status = 200, body: out } = look(JSON.parse(text));
        res.statusCode = status;
        return res.end(JSON.stringify(out));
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
beforeEach(() => { seen = []; looked = []; answer = paged; look = nothingShown; });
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

test("an incomplete preflight aborts before any page closes or any reopen advice is printed", async () => {
  for (const failed of ["broken", "empty1"]) {
    asked = [];
    looked = [];
    const run = await castPublish(["set", "-", "--team", "--json"], `${failed}\nplain1\n`);
    expect(run.code).toBe(1);
    expect(rows(run.out).every((r: any) => r.result === "not_known")).toBe(true);
    expect(asked.every((b) => b.dry_run)).toBe(true);
    expect(looked.length).toBe(1);
    expect(run.err).toContain("Nothing was closed. Close pages one by one by name.");
    expect(run.err).not.toContain("--public");
  }
}, 60_000);

test("each row is out before the run ends, and the dry run before it undoes a run that was cut off", async () => {
  asked = [];
  const dry = await castPublish(["set", "-", "--team", "--dry-run", "--json"], "plain1\nlocked1\n");
  expect(rows(dry.out).map((r: any) => r.result)).toEqual(["own_lock", "would_close"]);
  asked = [];
  expect((await castPublish(["set", "-", "--public"], dry.out)).code).toBe(0);
  expect(sent()).toEqual([["plain1", "public", false]]);
}, 60_000);

test("a list leaves open what another decision shows, in the dry run and in the real one, which looks again itself; naming the page alone closes it", async () => {
  const list = "plain1\nplain2\nlocked1\nwarm11\n";
  // Found on two different calls, and one of the two has a lock of its own to say so.
  look = (body) => ({ body: body.next ? { shown: ["locked1"], next: null } : { shown: ["plain2"], next: "on" } });
  asked = [];
  const dry = await castPublish(["set", "-", "--team", "--dry-run", "--json"], list);
  expect(looked.map((b) => [b.slugs, b.next, b.closed_so_far])).toEqual([[["plain1", "plain2", "locked1", "warm11"], undefined, 0], [["plain1", "plain2", "locked1", "warm11"], "on", 0]]);
  expect(rows(dry.out).map((r: any) => [r.slug, r.result])).toEqual([["locked1", "own_lock"], ["plain1", "would_close"], ["plain2", "shown_elsewhere"], ["warm11", "would_close"]]);
  expect([dry.code, dry.err.includes("decisions you may read"), dry.err.includes("addressed to you")]).toEqual([0, true, true]);

  // Asked with a decision since the dry run: the real run finds it, although it is given the dry run's own answer.
  look = (body) => ({ body: { shown: ["plain2", "warm11"].filter((s) => body.slugs.includes(s)), next: null } });
  asked = [];
  looked = [];
  const run = await castPublish(["set", "-", "--team", "--json"], dry.out);
  expect([looked[0].closed_so_far, looked[0].slugs.length]).toEqual([0, 4]);
  expect(rows(run.out).map((r: any) => [r.slug, r.result])).toEqual([["locked1", "own_lock"], ["plain1", "closed"], ["plain2", "shown_elsewhere"], ["warm11", "shown_elsewhere"]]);
  expect(asked.filter((b) => !b.dry_run).map((b) => b.slug)).toEqual(["plain1"]);

  asked = [];
  expect((await castPublish(["set", "-", "--public"], run.out)).code).toBe(0);
  expect(sent()).toEqual([["plain1", "public", false]]);
  const calls = looked.length;
  asked = [];
  await castPublish(["set", "plain2", "--team"], "");
  expect([sent(), looked.length]).toEqual([[["plain2", "team", false]], calls]);
}, 90_000);

test("after closing, a list is looked over once more, and what a decision shows by then is said with the command that opens it", async () => {
  // The first look finds nothing; by the second, a decision shows one of the pages that closed.
  look = () => ({ body: { shown: looked.length === 1 ? [] : ["plain2"], next: null } });
  asked = [];
  const run = await castPublish(["set", "-", "--team", "--json"], "plain1\nplain2\nlocked1\n");
  expect(looked.map((b) => [[...b.slugs].sort(), b.closed_so_far])).toEqual([[["locked1", "plain1", "plain2"], 0], [["plain1", "plain2"], 2]]);
  expect(rows(run.out).map((r: any) => [r.slug, r.result])).toEqual([["locked1", "own_lock"], ["plain1", "closed"], ["plain2", "closed"]]);
  expect([run.code, run.err.includes("cast publish set plain2 --public"), run.err.includes("cast publish set plain1")]).toEqual([1, true, false]);

  looked = [];
  look = () => (looked.length === 1 ? nothingShown() : { status: 400, body: { error: "Uncaught Error: gave up" } });
  const cut = await castPublish(["set", "-", "--team"], "plain1\nplain2\n");
  expect([cut.code, cut.err.includes("Could not finish checking the list")]).toEqual([1, true]);

  looked = [];
  look = nothingShown;
  expect([(await castPublish(["set", "-", "--team"], "plain1\nplain2\n")).code, looked.length]).toEqual([0, 2]);
  looked = [];
  await castPublish(["set", "-", "--team", "--dry-run"], "plain1\nplain2\n");
  expect(looked.length).toBe(1);
}, 90_000);

test("a list leaves open a page with more decisions than a closed one holds; named alone it closes", async () => {
  for (const dry of [["--dry-run"], []]) {
    asked = [];
    const run = await castPublish(["set", "-", "--team", "--json", ...dry], "plain1\nmany21\n");
    expect(rows(run.out).map((r: any) => [r.slug, r.result])).toEqual([["many21", "not_known"], ["plain1", "not_known"]]);
    expect(asked.filter((b) => b.slug === "many21").every((b) => b.dry_run)).toBe(true);
    expect(run.code).toBe(1);
    expect(run.err).toContain("Nothing was closed. Close pages one by one by name.");
    expect(asked.every((b) => b.dry_run)).toBe(true);
  }
  asked = [];
  await castPublish(["set", "many21", "--team"], "");
  expect(sent()).toEqual([["many21", "team", false]]);
}, 60_000);

const halfway: Record<string, () => Answer> = {
  "fails": () => ({ status: 400, body: { error: "Uncaught Error: gave up" } }),
  "does not say whether it was the last": () => ({ body: { shown: [] } }),
  "is asked to go on where it was": () => ({ body: { shown: [], next: "on" } }),
  "is empty": () => ({ body: null }),
};
test("a look that stops halfway closes nothing: what it found is said, and every other page is not known", async () => {
  for (const [name, second] of Object.entries(halfway)) {
    look = (body) => (body.next ? second() : { body: { shown: ["plain2"], next: "on" } });
    asked = [];
    const run = await castPublish(["set", "-", "--team", "--json"], "plain1\nplain2\n");
    expect([name, run.code, rows(run.out).map((r: any) => [r.slug, r.result])]).toEqual([name, 1, [["plain1", "not_known"], ["plain2", "not_known"]]]);
    expect(asked.every((b) => b.dry_run)).toBe(true);
    expect(run.err).toContain("Nothing was closed. Close pages one by one by name.");
  }
}, 90_000);


test("an inconclusive scan and a list limit give identical answers, and a named close still works", async () => {
  const list = "plain1\nmany21\n";
  const reports: Array<{ out: string; err: string; code: number | null }> = [];
  for (const unknown of [true, false]) {
    asked = [];
    look = () => ({ body: { shown: [], next: null, not_known: unknown } });
    const run = await castPublish(["set", "-", "--team", "--json"], list);
    reports.push(run);
    expect(run.code).toBe(1);
    expect(asked.every((body) => body.dry_run)).toBe(true);
    expect(rows(run.out)).toEqual(["many21", "plain1"].map((slug) => ({ slug, result: "not_known", note: "This page was not closed. Close pages one by one by name." })));
  }
  expect(reports[0]).toEqual(reports[1]);
  asked = [];
  expect((await castPublish(["set", "plain1", "--team"], "")).code).toBe(0);
  expect(sent()).toEqual([["plain1", "team", false]]);
}, 60_000);


test("a late list refusal keeps earlier closed rows honest and returns failure", async () => {
  asked = [];
  const run = await castPublish(["set", "-", "--team", "--json"], "plain1\nlate21\n");
  expect(rows(run.out)).toContainEqual({ slug: "late21", result: "not_known", note: "This page was not closed. Close pages one by one by name." });
  expect(rows(run.out).find((r: any) => r.slug === "plain1").result).toBe("closed");
  expect(run.code).toBe(1);
  expect(run.err).not.toContain("Nothing was closed");
  expect(asked.filter((b) => !b.dry_run).every((b) => b.from_list)).toBe(true);
}, 60_000);


test("a failed write is uncertain and gets a second look, unlike a failed preflight", async () => {
  asked = [];
  looked = [];
  look = () => ({ body: { shown: looked.length > 1 ? ["latebroken"] : [], next: null } });
  const run = await castPublish(["set", "-", "--team", "--json"], "latebroken\nplain1\n");
  expect(run.code).toBe(1);
  expect(rows(run.out).find((r: any) => r.slug === "latebroken").result).toBe("failed");
  expect(asked.some((b) => b.slug === "latebroken" && !b.dry_run)).toBe(true);
  expect(looked.length).toBe(2);
  expect(run.err).toContain("Closed or possibly closed");
  expect(rows(run.out).find((r: any) => r.slug === "plain1").result).toBe("closed");

  asked = [];
  const undo = await castPublish(["set", "-", "--public", "--json"], run.out);
  expect(undo.code).toBe(1);
  expect(undo.err).toContain("Not opened, because that run never learned whether it closed them: latebroken");
  expect(rows(undo.out).map((r: any) => [r.slug, r.result])).toEqual([["plain1", "opened"]]);
  expect(sent()).toEqual([["plain1", "public", false]]);
}, 60_000);
