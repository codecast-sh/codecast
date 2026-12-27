// The host half of bringing moments (learning-loop.md LL7): a repo's
// extractors and judges read for publishing, an extractor run the way a line
// station runs a script, and one daemon pass end to end against a fake server.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "./proc.js";
import { extractorLastWords, pruneHostMoments, runExtractor, shadowDir, tickMoments, type MomentClaim } from "./momentsHost.js";
import { publishRoot, readPublishSet } from "./momentsCommand.js";

let root: string;
let data: string;
const prevData = process.env.XDG_DATA_HOME;

const EXTRACTOR = `// Conversations for the comms judge.
// quiet: 10m
// timeout: 20s
const input = JSON.parse(await Bun.stdin.text());
if (input.subject === "boom") { console.error("no such thread"); process.exit(3); }
if (input.subject === "throws") { const e = new Error("connect ECONNREFUSED 127.0.0.1:5432"); (e as any).code = "ECONNREFUSED"; throw e; }
console.log(JSON.stringify({
  refs: [{ label: "thread", id: input.subject }],
  blocks: [{ type: "message", direction: "in", channel: "sms", at: input.at, sender: "Dana", body: "Tuesday?" }],
}));
`;

const JUDGE = `---
moment: conversation
projects: Agent Quality
mode: live
---
Read the conversation and say where the agent broke what we expect.
`;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "moments-repo-"));
  data = fs.mkdtempSync(path.join(os.tmpdir(), "moments-data-"));
  process.env.XDG_DATA_HOME = data;
  spawnSync("git", ["init", "-q"], { cwd: root });
  fs.mkdirSync(path.join(root, ".codecast/moments"), { recursive: true });
  fs.mkdirSync(path.join(root, ".codecast/judges"), { recursive: true });
  fs.writeFileSync(path.join(root, ".codecast/moments/conversation.ts"), EXTRACTOR);
  fs.writeFileSync(path.join(root, ".codecast/moments/Bad Name.ts"), "");
  fs.writeFileSync(path.join(root, ".codecast/judges/comms.md"), JUDGE);
  fs.writeFileSync(path.join(root, ".codecast/judges/broken.md"), "no header");
});

afterAll(() => {
  if (prevData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = prevData;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(data, { recursive: true, force: true });
});

const claim = (subject: string, storage: "host" | "codecast" = "host", timeout_ms = 20_000): MomentClaim => ({
  moment: `mo-${subject}`,
  source: "product-app",
  input: { kind: "conversation", subject, at: Date.parse("2026-10-09T14:00:00Z"), refs: {}, events: 2, moment: `mo-${subject}` },
  extractor: { path: ".codecast/moments/conversation.ts", root, version: "published", timeout_ms },
  storage,
});

describe("what a checkout publishes", () => {
  test("each extractor with its header and blob sha, each judge parsed, problems named", async () => {
    const set = await readPublishSet(root);
    const sha = spawnSync("git", ["hash-object", ".codecast/moments/conversation.ts"], { cwd: root, encoding: "utf8" }).stdout.trim();
    expect(set.extractors).toEqual([{ kind: "conversation", path: ".codecast/moments/conversation.ts", version: sha, quiet_ms: 600_000, timeout_ms: 20_000 }]);
    expect(set.judges.map((j) => [j.name, j.moment, j.mode, j.projects])).toEqual([["comms", "conversation", "live", ["Agent Quality"]]]);
    expect(set.problems.some((p) => p.includes("Bad Name.ts"))).toBe(true);
    expect(set.problems.some((p) => p.includes("broken.md"))).toBe(true);
  }, 60_000);
});

describe("where a publish binds its extractors", () => {
  test("the repository's own checkout, from any folder in it; a worktree is refused and names that checkout", async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "moments-root-")));
    const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    try {
      const repo = path.join(dir, "product");
      fs.mkdirSync(path.join(repo, ".codecast/moments"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".codecast/moments/conversation.ts"), "console.log('{}');\n");
      git(repo, "init", "-q");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "x");
      git(repo, "worktree", "add", "-q", path.join(repo, ".codecast/worktrees/state-audit"));
      git(repo, "worktree", "add", "-q", path.join(dir, "elsewhere"));
      expect(await publishRoot(repo)).toEqual({ root: repo });
      expect(await publishRoot(path.join(repo, ".codecast/moments"))).toEqual({ root: repo });
      for (const wt of [path.join(repo, ".codecast/worktrees/state-audit"), path.join(dir, "elsewhere")]) {
        const at = await publishRoot(path.join(wt, ".codecast"));
        expect(at).toEqual({ root: wt, worktree: expect.stringContaining(`is a worktree`) });
        expect((at as { worktree: string }).worktree).toEndWith(`cd ${repo}`);
      }
      expect(await publishRoot(dir)).toEqual({ error: expect.stringContaining("inside the product's repository") });
      // A bare clone has no checkout of its own: its worktree is where people work, and a publish binds there.
      git(dir, "clone", "-q", "--bare", repo, path.join(dir, "bare.git"));
      git(path.join(dir, "bare.git"), "worktree", "add", "-q", path.join(dir, "bare-main"));
      expect(await publishRoot(path.join(dir, "bare-main"))).toEqual({ root: path.join(dir, "bare-main") });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});

describe("a file that names its source", () => {
  test("publishes only to that source, and a publish elsewhere carries the files that name none, with only their problems", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moments-sources-"));
    try {
      fs.mkdirSync(path.join(dir, ".codecast/moments"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".codecast/judges"), { recursive: true });
      fs.writeFileSync(path.join(dir, ".codecast/moments/conversation.ts"), "// quiet: forever\nconsole.log('{}');\n");
      fs.writeFileSync(path.join(dir, ".codecast/moments/replay.ts"), "// quiet: 30m\n// source: product-posthog\nconsole.log('{}');\n");
      fs.writeFileSync(path.join(dir, ".codecast/judges/comms.md"), "---\nmoment: conversation\nprojects: Agent Quality\n---\nRead it.\n");
      fs.writeFileSync(path.join(dir, ".codecast/judges/visitor.md"), "---\nmoment: replay\nprojects: Funnel\nparts: none\nsource: Product-PostHog\n---\nSay what went wrong.\n");
      const replay = await readPublishSet(dir, "product-posthog");
      expect(replay.extractors.map((e) => e.kind)).toEqual(["replay"]);
      expect(replay.judges.map((j) => [j.name, j.parts])).toEqual([["visitor", ["none"]]]);
      expect(replay.files.map((f) => f.path)).toEqual([".codecast/moments/replay.ts", ".codecast/judges/visitor.md"]);
      expect(replay.problems).toEqual([]);
      const app = await readPublishSet(dir, "product-app");
      expect(app.extractors.map((e) => e.kind)).toEqual(["conversation"]);
      expect(app.judges.map((j) => j.name)).toEqual(["comms"]);
      expect(app.problems).toEqual([expect.stringContaining("conversation.ts: quiet")]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("running an extractor", () => {
  test("its stdout is the moment, at the file's current version", async () => {
    const r = await runExtractor(claim("t_81"));
    expect(r.error).toBeUndefined();
    expect(JSON.parse(r.output!).refs).toEqual([{ label: "thread", id: "t_81" }]);
    expect(r.version).toMatch(/^[0-9a-f]{40}$/);
  }, 60_000);

  test("a failing extractor says why, in its own last words", async () => {
    const r = await runExtractor(claim("boom"));
    expect(r.error).toBe("the extractor exited 3: no such thread");
  }, 60_000);

  test("an uncaught throw names its error, not bun's version footer", async () => {
    const r = await runExtractor(claim("throws"));
    expect(r.error).toBe('the extractor exited 1: error: connect ECONNREFUSED 127.0.0.1:5432 code: "ECONNREFUSED"');
  }, 60_000);
});

describe("an extractor's last words", () => {
  test("keeps the error and its fields, drops the source excerpt, frames, blanks and footer", () => {
    const stderr = [
      '1 | const e = new Error("db unreachable");',
      "                  ^",
      "error: db unreachable",
      ' code: "ECONNRESET"',
      "",
      "      at /tmp/a.ts:1:15",
      "",
      "Bun v1.4.4 (macOS arm64)",
      "",
    ].join("\n");
    expect(extractorLastWords(stderr)).toBe('error: db unreachable code: "ECONNRESET"');
  });

  test("drops the workflow annotation bun adds under GitHub Actions", () => {
    const stderr = 'error: db unreachable\n code: "ECONNRESET"\n::error file=a.ts,line=1,col=15,title=error: db unreachable::%0A      at /tmp/a.ts:1:15\n';
    expect(extractorLastWords(stderr)).toBe('error: db unreachable code: "ECONNRESET"');
  });

  test("plain stderr keeps its last lines", () => {
    expect(extractorLastWords("[config] warming up\nno such thread\n")).toBe("[config] warming up no such thread");
  });
});

describe("one daemon pass", () => {
  test("claims, extracts, keeps a host body here, and hands the output back", async () => {
    const posts: Array<{ route: string; body: any }> = [];
    const results = await tickMoments({
      deviceId: "dev-1",
      post: async (route, body) => {
        posts.push({ route, body });
        if (route === "/cli/moments/claim") return [claim("t_81"), claim("boom", "codecast")];
        return { moment: body.moment, status: body.output ? "ready" : "waiting", ...(body.error ? { error: body.error } : {}) };
      },
    });
    expect(results).toEqual([
      { moment: "mo-t_81", status: "ready" },
      { moment: "mo-boom", status: "waiting", error: "the extractor exited 3: no such thread" },
    ]);
    // Extractors run side by side, so the hand backs arrive in either order.
    const complete = posts.find((p) => p.route === "/cli/moments/complete" && p.body.moment === "mo-t_81")!;
    expect(complete.body).toMatchObject({ device_id: "dev-1", moment: "mo-t_81" });
    expect(JSON.parse(complete.body.output).blocks).toHaveLength(1);
    const kept = path.join(shadowDir(), "product-app", "mo-t_81.json");
    expect(shadowDir().startsWith(data)).toBe(true);
    expect(JSON.parse(fs.readFileSync(kept, "utf8")).output.refs[0].id).toBe("t_81");
    expect(fs.statSync(kept).mode & 0o777).toBe(0o600);
    // A codecast-stored claim is never written on the host.
    expect(fs.existsSync(path.join(shadowDir(), "product-app", "mo-boom.json"))).toBe(false);
  }, 60_000);

  test("judging handed back to this machine runs here and its replies go to /cli/moments/judged", async () => {
    const posts: Array<{ route: string; body: any }> = [];
    const asked: any[] = [];
    const request = { model: "claude-sonnet-5-5", max_tokens: 16000, system: "Judge it.", prompt: "<moment>...</moment>", output: "json" as const };
    const record = { kind: "conversation", subject: "t_81", blocks: [], refs: [] };
    await tickMoments({
      deviceId: "dev-1",
      post: async (route, body) => {
        posts.push({ route, body });
        if (route === "/cli/moments/claim") return [claim("t_81", "codecast")];
        if (route === "/cli/moments/complete") return { moment: body.moment, status: "ready", judged: [], judge_here: { moment: body.moment, clock: 5, record, lines: ["ex-1"], requests: [{ judge: "comms", request }, { judge: "tone", request }] } };
        return { moment: body.moment, judged: [{ judge: "comms", status: "ok", findings: 0, filed: 0, cost_usd: 0 }] };
      },
      judgeCall: async (spec) => {
        asked.push(spec);
        return asked.length === 1
          ? { ok: true, text: '{"deviations": []}', usage: { input_tokens: 9, output_tokens: 3 }, cost_usd: 0, model: spec.model, stop_reason: "end_turn" }
          : { ok: false, reason: "failed", error: "the answer held no JSON", cost_usd: 0, model: spec.model };
      },
    });
    expect(asked).toEqual([request, request]);
    const judged = posts.find((p) => p.route === "/cli/moments/judged")!;
    expect(judged.body).toEqual({
      device_id: "dev-1", moment: "mo-t_81", clock: 5, lines: ["ex-1"], record: JSON.stringify(record),
      results: [
        { judge: "comms", result: { ok: true, text: '{"deviations": []}', input_tokens: 9, output_tokens: 3, stop_reason: "end_turn" } },
        { judge: "tone", result: { ok: false, error: "the answer held no JSON" } },
      ],
    });
  }, 60_000);

  test("host bodies past 30 days are pruned", () => {
    const kept = path.join(shadowDir(), "product-app", "mo-t_81.json");
    const old = (Date.now() - 31 * 24 * 60 * 60_000) / 1000;
    fs.utimesSync(kept, old, old);
    // Someone else's folder and notes under a source are left alone, and do not stop the prune.
    const foreign = path.join(shadowDir(), "product-app", "m-scratch");
    fs.mkdirSync(foreign, { recursive: true });
    const note = path.join(shadowDir(), "product-app", "build.ts");
    fs.writeFileSync(note, "");
    fs.utimesSync(foreign, old, old);
    fs.utimesSync(note, old, old);
    expect(pruneHostMoments(Date.now())).toBe(1);
    expect(fs.existsSync(kept)).toBe(false);
    expect(fs.existsSync(foreign)).toBe(true);
    expect(fs.existsSync(note)).toBe(true);
  });
});
