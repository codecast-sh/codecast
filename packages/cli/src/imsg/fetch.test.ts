// The downloaded imsg, end to end against a local server: a fixture binary
// signed ad hoc as sh.codecast.imsg stands in for the Developer ID build, and
// a test requirement (`identifier "sh.codecast.imsg"`) for codecast's. The
// real requirement refuses the same fixture. A download lands only when its
// sha256 is the pin and its signature passes; an interrupted one resumes with
// a Range request, or starts over when the server ignores the range; a hash or
// signature mismatch is deleted and refused.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkSignature, ensureImsgBinary, imsgDirName } from "./fetch.js";
import { IMSG_REQUIREMENT, builtImsgPin, imsgDownloadUrl, parseImsgPin, type ImsgPin } from "./pin.js";

const TEST_REQUIREMENT = 'identifier "sh.codecast.imsg"';
const work = fs.mkdtempSync(path.join(os.tmpdir(), "cast-imsg-fetch-"));

function signedCopy(identifier: string, name: string): { file: string; bytes: Buffer; pin: ImsgPin } {
  const file = path.join(work, name);
  fs.copyFileSync("/usr/bin/true", file);
  const r = spawnSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", identifier, file], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr);
  const bytes = fs.readFileSync(file);
  return { file, bytes, pin: { version: "test", sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length } };
}

type Mode = { status?: number; dropAfter?: number; ignoreRange?: boolean };
let good: ReturnType<typeof signedCopy>;
let other: ReturnType<typeof signedCopy>;
let serving: Buffer;
let plan: Mode[] = [];
let requests: Array<{ range: string | null }> = [];
let server: ReturnType<typeof Bun.serve>;
let root: string;

const url = () => `http://127.0.0.1:${server.port}/imsg`;
const run = (pin: ImsgPin, extra: Record<string, unknown> = {}) =>
  ensureImsgBinary({ pin, root, url: url(), requirement: TEST_REQUIREMENT, sleep: async () => {}, ...extra });
const current = () => fs.readFileSync(path.join(root, "current"), "utf8").trim();

describe.if(process.platform === "darwin")("ensureImsgBinary", () => {
  beforeAll(() => {
    good = signedCopy("sh.codecast.imsg", "good");
    other = signedCopy("com.example.other", "other");
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const range = req.headers.get("range");
        requests.push({ range });
        const mode = plan.shift() ?? {};
        if (mode.status) return new Response("no", { status: mode.status });
        let start = 0;
        const m = /^bytes=(\d+)-$/.exec(range ?? "");
        if (m && !mode.ignoreRange) start = Number(m[1]);
        const body = serving.subarray(start, mode.dropAfter !== undefined ? start + mode.dropAfter : undefined);
        if (mode.dropAfter !== undefined) {
          // Half the bytes, then the connection breaks.
          const stream = new ReadableStream({
            start(c) {
              c.enqueue(body);
              // Let the bytes reach the client before the break.
              setTimeout(() => c.error(new Error("connection reset")), 100);
            },
          });
          return new Response(stream, { status: start ? 206 : 200 });
        }
        return new Response(new Uint8Array(body), { status: start ? 206 : 200 });
      },
    });
  });
  afterAll(() => {
    server.stop(true);
    fs.rmSync(work, { recursive: true, force: true });
  });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(work, "root-"));
    plan = [];
    requests = [];
    serving = good.bytes;
  });

  test("downloads, checks hash and signature, and names it current; a second call downloads nothing", async () => {
    const first = await run(good.pin);
    expect(first).toEqual({ ok: true, path: path.join(root, imsgDirName(good.pin), "imsg"), downloaded: true });
    expect(current()).toBe(imsgDirName(good.pin));
    expect(fs.statSync(first.ok ? first.path : "").mode & 0o777).toBe(0o755);
    expect(await run(good.pin)).toMatchObject({ ok: true, downloaded: false });
    expect(requests.length).toBe(1);
  });

  test("a hash mismatch is refused and leaves nothing behind", async () => {
    const pin = { ...good.pin, sha256: "0".repeat(64) };
    const r = await run(pin);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("not the " + "0".repeat(64));
    // One clean restart, then refusal.
    expect(requests.length).toBe(2);
    expect(fs.readdirSync(path.join(root, imsgDirName(pin)))).toEqual([]);
    expect(fs.existsSync(path.join(root, "current"))).toBe(false);
  });

  test("a signature mismatch (signed as another program) is refused and deleted", async () => {
    serving = other.bytes;
    const r = await run(other.pin);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("not signed by codecast");
    expect(fs.readdirSync(path.join(root, imsgDirName(other.pin)))).toEqual([]);
  });

  test("codecast's real requirement refuses an ad hoc build", async () => {
    const r = await run(good.pin, { requirement: IMSG_REQUIREMENT });
    expect(r.ok).toBe(false);
    expect(await checkSignature(good.file, TEST_REQUIREMENT)).toEqual({ state: "good" });
    expect(await checkSignature(good.file)).toMatchObject({ state: "bad" });
  });

  test("a codesign stopped at its limit is unanswered, not a bad signature", async () => {
    const slow = path.join(work, "slow-codesign");
    fs.writeFileSync(slow, "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    expect(await checkSignature(good.file, TEST_REQUIREMENT, slow, 200)).toMatchObject({ state: "unanswered" });
    expect(await checkSignature(good.file, TEST_REQUIREMENT, path.join(work, "no-codesign"))).toMatchObject({ state: "unanswered" });
  });

  test("an unanswered check keeps the file, on disk or just downloaded, and the next run downloads nothing", async () => {
    const unanswered = { checkSignature: async () => ({ state: "unanswered" as const, why: "codesign gave no answer" }) };
    const dir = path.join(root, imsgDirName(good.pin));
    expect(await run(good.pin, unanswered)).toEqual({ ok: false, reason: expect.stringContaining("check again") });
    expect(fs.readdirSync(dir)).toEqual(["imsg.part"]);
    expect(await run(good.pin)).toMatchObject({ ok: true });
    expect(requests.length).toBe(1);

    expect(await run(good.pin, unanswered)).toEqual({ ok: false, reason: expect.stringContaining("check again") });
    expect(fs.readdirSync(dir)).toEqual(["imsg"]);
    expect(await run(good.pin)).toMatchObject({ ok: true, downloaded: false });
    expect(requests.length).toBe(1);
  });

  test("an interrupted download resumes from where it stopped", async () => {
    const half = Math.floor(good.pin.size / 2);
    plan = [{ dropAfter: half }];
    const r = await run(good.pin);
    expect(r).toMatchObject({ ok: true, downloaded: true });
    expect(requests[0].range).toBeNull();
    expect(requests[1].range).toBe(`bytes=${half}-`);
  });

  test("a server that ignores the range starts the file over cleanly", async () => {
    plan = [{ dropAfter: 1000 }, { ignoreRange: true }];
    const r = await run(good.pin);
    expect(r).toMatchObject({ ok: true, downloaded: true });
    expect(requests[1].range).toBe("bytes=1000-");
    expect(createHash("sha256").update(fs.readFileSync(r.ok ? r.path : "")).digest("hex")).toBe(good.pin.sha256);
  });

  test("server errors are retried with backoff, then reported", async () => {
    const waits: number[] = [];
    plan = [{ status: 503 }, { status: 502 }];
    expect(await run(good.pin, { sleep: async (ms: number) => void waits.push(ms) })).toMatchObject({ ok: true });
    expect(waits).toEqual([1000, 2000]);
    plan = Array(3).fill({ status: 500 });
    root = fs.mkdtempSync(path.join(work, "root-"));
    const r = await run(good.pin, { attempts: 3 });
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("after 3 tries: HTTP 500") });
  });

  test("a missing upload is refused at once", async () => {
    plan = [{ status: 404 }];
    const r = await run(good.pin);
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("never uploaded") });
    expect(requests.length).toBe(1);
  });

  test("a tampered file on disk is replaced, and a new pin prunes the old build", async () => {
    const first = await run(good.pin);
    if (!first.ok) throw new Error(first.reason);
    fs.appendFileSync(first.path, "x");
    expect(await run(good.pin)).toMatchObject({ ok: true, downloaded: true });

    serving = other.bytes;
    const r = await run(other.pin, { requirement: 'identifier "com.example.other"' });
    expect(r).toMatchObject({ ok: true, downloaded: true });
    expect(current()).toBe(imsgDirName(other.pin));
    expect(fs.existsSync(path.join(root, imsgDirName(good.pin)))).toBe(false);
  });

  test("a build with no pin never downloads", async () => {
    const r = await ensureImsgBinary({ pin: null, root, url: url() });
    expect(r).toEqual({ ok: false, reason: expect.stringContaining("built without an imsg") });
    expect(requests.length).toBe(0);
  });
});

describe("the pin", () => {
  test("parses only a full sha256 and a positive size", () => {
    const sha = "a".repeat(64);
    expect(parseImsgPin(JSON.stringify({ version: "1", sha256: sha, size: 5 }))).toEqual({ version: "1", sha256: sha, size: 5 });
    expect(parseImsgPin(JSON.stringify({ sha256: "abc", size: 5 }))).toBeNull();
    expect(parseImsgPin(JSON.stringify({ sha256: sha, size: 0 }))).toBeNull();
    expect(parseImsgPin("")).toBeNull();
    expect(parseImsgPin("{")).toBeNull();
  });

  test("a source run reads the environment; the URL is content-addressed", () => {
    const sha = "b".repeat(64);
    expect(builtImsgPin({ CODECAST_IMSG_PIN: JSON.stringify({ sha256: sha, size: 1 }) })?.sha256).toBe(sha);
    expect(builtImsgPin({})).toBeNull();
    expect(imsgDownloadUrl({ version: "", sha256: sha, size: 1 })).toBe(`https://dl.codecast.sh/imsg/${sha}/imsg`);
  });
});
