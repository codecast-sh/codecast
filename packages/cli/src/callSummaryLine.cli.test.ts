// `cast call <id>` on an ended call with no summary, run as a real process
// against a fake server: a call with no lines says it has no transcript,
// however long it ran, and only one with a few lines is "too short".
import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const HOUR = 3_600_000;
const START = 1_797_872_985_261;
const CALL_ID = "mn7hk6ajp954bh41myp2wejk6h8mgpbt";
let home: string;
let server: http.Server;
let segments: unknown[] = [];
let words: Record<string, unknown> = {};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const call = {
        _id: CALL_ID, room_key: "dm:a:b", status: "ended", started_at: START, ended_at: START + 2 * HOUR,
        summary: null, summary_status: "skipped", action_items: [], participants: [], routes: [], segments, ...words,
      };
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(req.url === "/cli/calls/get" ? call : {}));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-call-line-"));
  const dir = path.join(home, ".codecast");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    auth_token: "test-token", convex_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  }));
});

afterAll(() => {
  server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function castCall(): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(import.meta.dir, "main.ts"), "call", CALL_ID], {
      env: { ...process.env, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("error", reject);
    child.on("close", () => resolve(out));
  });
}

test("a two hour call with no lines says it has no transcript, not that it was short", async () => {
  segments = [];
  const out = await castCall();
  expect(out).toContain("No transcript.");
  expect(out.toLowerCase()).not.toContain("too short");
}, 60_000);

test("a call with a few lines is still too short to summarize", async () => {
  segments = [{ seq: 1, speaker_id: "a", speaker_name: "Ada", text: "ship it", t0: 0, t1: 900 }];
  const out = await castCall();
  expect(out).toContain("Too short to summarize.");
  expect(out).not.toContain("No transcript.");
}, 60_000);

test("a call whose recording could not be transcribed says so, with the reason", async () => {
  segments = [];
  words = { transcribe_status: "failed", transcribe_error: "Transcription timed out.", last_seq: 0 };
  const out = await castCall();
  expect(out).toContain("The recording could not be transcribed. (Transcription timed out.)");
  expect(out).not.toContain("No transcript.");
}, 60_000);
