// `cast links` and `cast fork` run as real processes against a fake server. On a
// machine with several live sessions in one project, each must name the session
// it runs in, never the sibling whose transcript is newest.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { claudeProjectDirName } from "./projectPathResolver.js";

const MINE = "3d836e76-071e-4edf-992c-371129755d7d";
const SIBLING = "7fb4c700-1111-4222-8333-444455556666";
let home: string;
let work: string;
let server: http.Server;
let asked: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const sent = body ? JSON.parse(body) : {};
      let out: unknown = {};
      if (req.url === "/cli/session-links") {
        asked.push(sent.session_id);
        out = { dashboard_url: `https://codecast.sh/conversation/${sent.session_id}`, share_url: "", title: "t" };
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(out));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codecast-own-session-")));
  work = path.join(home, "work");
  fs.mkdirSync(work);
  const transcripts = path.join(home, ".claude", "projects", claudeProjectDirName(work));
  fs.mkdirSync(transcripts, { recursive: true });
  fs.writeFileSync(path.join(transcripts, `${SIBLING}.jsonl`), "{}\n");
  const dir = path.join(home, ".codecast");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    auth_token: "test-token", user_id: "u1", convex_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  }));
});

afterAll(() => {
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function cast(args: string[], extra: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dir, "main.ts"), ...args], {
      cwd: work,
      env: { PATH: process.env.PATH, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), NO_COLOR: "1", ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });
}

test("links names the session it runs in, not the sibling with the newest transcript", async () => {
  const out = await cast(["links"], { CLAUDE_CODE_SESSION_ID: MINE });
  expect(asked).toEqual([MINE]);
  expect(out).toContain(MINE);
  expect(out).not.toContain(SIBLING);
}, 60_000);

test("fork with no id asks about the session it runs in", async () => {
  asked = [];
  await cast(["fork", "--tip", "try another way"], { CLAUDE_CODE_SESSION_ID: MINE });
  expect(asked[0]).toBe(MINE);
}, 60_000);
