import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { PublishDeps } from "./castApi.js";
import { pollingCommand, pollingOn, shepherdWithoutApp } from "./shepherdWatch.js";
import { T0, answer, comment, fakeGh, pullRequest } from "./watchedPr.testkit.js";

let dir: string;
let before: string | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-watch-"));
  before = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = dir;
});
afterEach(() => {
  if (before === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = before;
  fs.rmSync(dir, { recursive: true, force: true });
});

const failIt = (message: string): never => { throw new Error(message); };

describe("the setting", () => {
  test("it is off until a person turns it on, and the file holds exactly that", () => {
    expect(pollingOn()).toBe(false);
    expect(pollingCommand("status", failIt)).toContain("off");
    expect(pollingCommand("on", failIt)).toContain("polling is on");
    expect(pollingOn()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).shepherd_polling).toBe(true);
    pollingCommand("off", failIt);
    expect(pollingOn()).toBe(false);
  });

  test("it keeps what else the config holds", () => {
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ web_url: "https://codecast.example" }));
    pollingCommand("on", failIt);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"))).toEqual({ web_url: "https://codecast.example", shepherd_polling: true });
  });

  test("an unknown word is refused", () => {
    expect(() => pollingCommand("maybe", failIt)).toThrow("Unknown setting");
  });
});

describe("turning a pull request on without the App", () => {
  // A codecast that records what it is sent.
  let server: http.Server;
  let sent: Array<{ url: string; body: any }>;
  let deps: PublishDeps;
  beforeEach(async () => {
    sent = [];
    server = http.createServer((req, res) => {
      let text = "";
      req.on("data", (d) => { text += d; });
      req.on("end", () => {
        sent.push({ url: req.url ?? "", body: JSON.parse(text) });
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ pull_request: { repository: "acme/widgets", number: 7, title: "Add the thing", enabled: true, wakes: "work", session_short_id: "jx7c6zk", shepherd_state: "watching" } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    deps = { getCliEndpoint: () => ({ siteUrl: `http://127.0.0.1:${port}`, apiToken: "cli-token-for-tests" }) } as unknown as PublishDeps;
  });
  afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const locator = { repository: "acme/widgets", number: 7 };
  const look = (gh: ReturnType<typeof fakeGh>) => ({ run: gh.run, now: () => T0 });

  test("with polling off it says how to turn it on and sends nothing", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    await expect(shepherdWithoutApp(deps, { action: "on", locator, session: "jx7c6zk" }, look(gh))).rejects.toThrow("cast pr shepherd polling on");
    expect(sent).toHaveLength(0);
    expect(gh.calls).toHaveLength(0);
  });

  test("when gh cannot read it, it says why and turns nothing on", async () => {
    pollingCommand("on", failIt);
    const gh = fakeGh({ code: 1, stdout: "", stderr: "gh auth login" });
    await expect(shepherdWithoutApp(deps, { action: "on", locator, session: "jx7c6zk" }, look(gh))).rejects.toThrow("gh is signed out");
    expect(sent).toHaveLength(0);
  });

  test("a pull request gh can read is sent with what is on it, and the token stays on the machine", async () => {
    pollingCommand("on", failIt);
    process.env.GH_TOKEN = "fake-token-for-the-test";
    const gh = fakeGh(answer([pullRequest({ comments: { pageInfo: { hasPreviousPage: false }, nodes: [comment(3, -5)] } })]));
    const result = await shepherdWithoutApp(deps, { action: "on", locator, session: "jx7c6zk", wakes: "everything" }, look(gh));
    delete process.env.GH_TOKEN;
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("/cli/pr/watch");
    expect(sent[0].body).toMatchObject({ action: "on", repository: "acme/widgets", number: 7, session: "jx7c6zk", wakes: "everything", read_ago_ms: 0 });
    expect(sent[0].body.notes.map((n: any) => n.github_id)).toEqual([3]);
    expect(JSON.stringify(sent)).not.toContain("fake-token-for-the-test");
    expect(result.pull_request).toMatchObject({ source: "gh", shepherd: { session_short_id: "jx7c6zk", enabled: true } });
  });

  test("off and status go to the server without reading GitHub", async () => {
    const gh = fakeGh(answer([pullRequest()]));
    await shepherdWithoutApp(deps, { action: "status", locator }, look(gh));
    await shepherdWithoutApp(deps, { action: "off", locator }, look(gh));
    expect(sent.map((s) => s.body.action)).toEqual(["status", "off"]);
    expect(gh.calls).toHaveLength(0);
  });

  test("without a number there is nothing to read", async () => {
    const result = await shepherdWithoutApp(deps, { action: "on", locator: { repository: "acme/widgets" } }, look(fakeGh(answer([]))));
    expect(result.pull_request).toBeNull();
  });
});
