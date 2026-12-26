import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PAGE_SHOT_PASS_PATH, PAGE_SHOT_REFUSALS, PAGE_SHOT_URL } from "@codecast/shared/contracts/pageShot";
import { parseShotWidths, shotNotes, takePageShot, type ShotDeps } from "./publishShot";

const drawn = {
  version: 3,
  seconds: 6,
  pages: [{ width: 390, height: 2000, cut: false, strips: [
    { width: 390, y: 0, height: 1200, jpeg_base64: Buffer.from("top").toString("base64") },
    { width: 390, y: 1200, height: 800, jpeg_base64: Buffer.from("rest").toString("base64") },
  ] }],
  left_out: { writes: 0, addresses: 0, frames: 0 },
};

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "shot-test-")); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A server that answers each drawing request with the next of `answers`. */
function server(o: { password?: boolean; refuse?: string; answers?: Array<[number, unknown]> } = {}) {
  const posts: Array<{ path: string; body: any }> = [];
  const draws: any[] = [];
  const waits: number[] = [];
  const answers = [...(o.answers ?? [[200, drawn]])] as Array<[number, unknown]>;
  const deps: ShotDeps = {
    post: async (p, body) => {
      posts.push({ path: p, body });
      if (p === "/cli/artifacts/unlock") return { k: "page-key" };
      return o.refuse ? { ok: false, message: o.refuse } : { ok: true, version: 3, password: !!o.password };
    },
    fetchImpl: (async (url: string, init: RequestInit) => {
      expect(url).toBe(PAGE_SHOT_URL);
      draws.push(JSON.parse(String(init.body)));
      const [status, body] = answers.shift()!;
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch,
    sleep: async (ms) => { waits.push(ms); },
  };
  return { deps, posts, draws, waits };
}

describe("cast publish shot", () => {
  test("sends the server only the hash of the pass, and saves the strips in order", async () => {
    const s = server();
    const shot = await takePageShot(s.deps, { slug: "abc123", widths: [390], dir });
    expect(s.posts).toEqual([{ path: PAGE_SHOT_PASS_PATH, body: { slug: "abc123", pass_hash: crypto.createHash("sha256").update(s.draws[0].pass).digest("hex") } }]);
    expect(s.draws[0]).toEqual({ pass: s.draws[0].pass, widths: [390] });
    expect(shot.files.map((f) => fs.readFileSync(f.path, "utf8"))).toEqual(["top", "rest"]);
    expect(shot.files.map((f) => path.basename(f.path))).toEqual(["abc123-v3-390-01.jpg", "abc123-v3-390-02.jpg"]);
    expect(fs.statSync(shot.files[0].path).mode & 0o077).toBe(0);
  });

  test("a page with a password and none given: no drawing is asked for", async () => {
    const s = server({ password: true });
    await expect(takePageShot(s.deps, { slug: "abc123", widths: [390], dir })).rejects.toThrow(PAGE_SHOT_REFUSALS.password);
    expect(s.draws).toEqual([]);
  });

  test("a page with a password, given one: its key goes with the pass, the password does not", async () => {
    const s = server({ password: true });
    await takePageShot(s.deps, { slug: "abc123", widths: [390], password: "made-up", dir });
    expect(s.posts[1]).toEqual({ path: "/cli/artifacts/unlock", body: { slug: "abc123", password: "made-up" } });
    expect(s.draws[0].k).toBe("page-key");
    expect(JSON.stringify(s.draws)).not.toContain("made-up");
  });

  test("a password for a page without one is not sent anywhere", async () => {
    const s = server();
    await takePageShot(s.deps, { slug: "abc123", widths: [390], password: "made-up", dir });
    expect(JSON.stringify([s.posts, s.draws])).not.toContain("made-up");
  });

  test("a busy server is asked again with a new pass, and not forever", async () => {
    const busy: [number, unknown] = [429, { reason: "busy", error: PAGE_SHOT_REFUSALS.busy }];
    const s = server({ answers: [busy, [200, drawn]] });
    await takePageShot(s.deps, { slug: "abc123", widths: [390], dir });
    expect(s.waits).toHaveLength(1);
    expect(s.draws[0].pass).not.toBe(s.draws[1].pass);

    const full = server({ answers: [busy, busy, busy, busy] });
    await expect(takePageShot(full.deps, { slug: "abc123", widths: [390], dir })).rejects.toThrow(PAGE_SHOT_REFUSALS.busy);
    expect(full.draws).toHaveLength(4);
  });

  test("the day's time used up says so and when there is room, and leaves no file", async () => {
    const s = server({ answers: [[429, { reason: "budget", error: PAGE_SHOT_REFUSALS.budget, retry_at: Date.UTC(2030, 0, 2) }]] });
    await expect(takePageShot(s.deps, { slug: "abc123", widths: [390], dir })).rejects.toThrow(/used up\. There is room again at/);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("a refused page and a server that answers nonsense are both no picture", async () => {
    await expect(takePageShot(server({ refuse: PAGE_SHOT_REFUSALS.not_found }).deps, { slug: "abc123", widths: [390], dir })).rejects.toThrow(PAGE_SHOT_REFUSALS.not_found);
    await expect(takePageShot(server({ answers: [[200, {}]] }).deps, { slug: "abc123", widths: [390], dir })).rejects.toThrow("answered 200");
  });

  test("widths: a phone and a laptop unless given, and only whole numbers in range", () => {
    expect(parseShotWidths(undefined)).toEqual([390, 1280]);
    expect(parseShotWidths("390, 800")).toEqual([390, 800]);
    for (const bad of ["", "wide", "390,", "100", "390.5"]) expect(() => parseShotWidths(bad)).toThrow("--width");
  });

  test("what the pictures lack is said", () => {
    expect(shotNotes(drawn)).toEqual([]);
    const notes = shotNotes({ ...drawn, pages: [{ ...drawn.pages[0], height: 30_000, cut: true }], left_out: { writes: 1, addresses: 2, frames: 1 } });
    expect(notes).toHaveLength(4);
    expect(notes[1]).toContain("1 request that would write.");
  });
});
