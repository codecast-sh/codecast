import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { CHECKOUT_PATHS_MAX, levelAskClientId, LEVEL_STUCK_FILE_MS, type CheckoutLevel, type CheckoutTold } from "@codecast/shared/contracts/checkouts";
import { conflictGroups, dirtyPaths, groupUncommitted, LEVEL_OWNER_MS, LEVEL_SEND_BACKOFF_MAX_MS, levelSendBackoffMs, loadCheckoutState, newestSessionOnMachine, nextLevel, recheckHeld, reportCheckouts, standingParentFor, startClearer, tellWriters } from "./checkoutReport.js";
import type { SessionEdits } from "./attribute.js";
import type { LevelResult } from "./level.js";
import { updateSyncRecord } from "../syncLedger.js";

// What a machine reports of its checkouts, and the one ask for help a stuck level makes (ct-98780). Synthetic
// repositories and sessions only; the config dir is a temp one, so no real transcript is read.

const base = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-report-"));
const tmp = (prefix: string) => fs.mkdtempSync(path.join(base, prefix));
let configDir: string;
let savedDir: string | undefined;
beforeAll(() => { savedDir = process.env.CODECAST_DIR; configDir = tmp("checkout-config-"); process.env.CODECAST_DIR = configDir; });
afterAll(() => { if (savedDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = savedDir; fs.rmSync(base, { recursive: true, force: true }); });

const MIN = 60_000;
// A pass that must not brief anyone: a call is a failed send, never a told writer.
const neverSend = async (): Promise<"failed"> => { throw new Error("no brief was expected"); };
const refused = (root: string, conflicts: string[], to = "a".repeat(40), from = "f".repeat(40)): { root: string; gitDir: string; result: LevelResult } => ({
  root, gitDir: `${root}/.git`, result: { ok: false, from, to, written: [], deleted: [], absorbed: [], merged: [], kept: [], conflicts, reason: `${conflicts.length} file(s) changed here and in ${to.slice(0, 9)} without a clean merge` },
});
const levelled = (root: string): { root: string; gitDir: string; result: LevelResult } => ({ root, gitDir: `${root}/.git`, result: { ...refused(root, []).result, ok: true, reason: undefined } });
const session = (id: string, over: Partial<SessionEdits> = {}): SessionEdits => ({ sessionId: id, conversationId: `conv_${id}`, client: "claude", transcript: `/t/${id}.jsonl`, edits: new Map(), lastText: null, lastActivity: 0, status: null, ...over });

describe("the level sweep's state on a checkout", () => {
  test("the same files refused again keep the episode they started, though main (and the reason's sha) moved", () => {
    const a = nextLevel({}, refused("/r", ["b.ts", "a.ts"]), 1_000);
    expect(a.level).toEqual({ state: "stuck", files: ["a.ts", "b.ts"], reason: expect.stringContaining("without a clean merge"), since: 1_000, told: [] });
    const told: CheckoutTold[] = [{ at: 5_000, files: 2, to: "finding" }];
    const b = nextLevel({ ...a.state, stuck: { ...a.state.stuck!, told } }, refused("/r", ["a.ts", "b.ts"], "c".repeat(40)), 9_000);
    expect(b.level).toMatchObject({ state: "stuck", since: 1_000, told });
    // Other files: a new episode, asked about again in its own time.
    expect(nextLevel(b.state, refused("/r", ["c.ts"]), 10_000).level).toMatchObject({ since: 10_000, told: [] });
  });

  test("a hold whose files change while any of them still conflicts keeps its clock and who it told, so a busy checkout still reaches its ask", () => {
    const told: CheckoutTold[] = [{ at: 5_000, files: 1, to: "session", conversation_id: "conv_a" }];
    const a = nextLevel({}, refused("/r", ["a.ts"]), 1_000);
    // Main touched another dirty file, then a writer fixed the first: the same hold all along.
    const grown = nextLevel({ ...a.state, stuck: { ...a.state.stuck!, told } }, refused("/r", ["a.ts", "b.ts"]), 2_000);
    expect(grown.level).toMatchObject({ state: "stuck", files: ["a.ts", "b.ts"], since: 1_000, told });
    const moved = nextLevel(grown.state, refused("/r", ["b.ts", "c.ts"]), 3_000);
    expect(moved.level).toMatchObject({ files: ["b.ts", "c.ts"], since: 1_000, told });
    // A refusal naming no file (HEAD moved under the level) says nothing new: the hold and its files stand.
    const raced = nextLevel(moved.state, refused("/r", []), 4_000);
    expect(raced.level).toMatchObject({ state: "stuck", files: ["b.ts", "c.ts"], since: 1_000, told });
    expect(nextLevel(raced.state, refused("/r", ["c.ts"]), 5_000).level).toMatchObject({ since: 1_000, told });
  });

  test("a level ends the episode and says when; a skip says why; at upstream reads level", () => {
    const stuck = nextLevel({}, refused("/r", ["a.ts"]), 1_000).state;
    const done = nextLevel(stuck, levelled("/r"), 2_000);
    expect(done.level).toEqual({ state: "level", levelled_at: 2_000 });
    expect(done.state.stuck).toBeUndefined();
    expect(nextLevel(done.state, { root: "/r", skipped: "level" }, 3_000).level).toEqual({ state: "level", levelled_at: 2_000 });
    expect(nextLevel(done.state, { root: "/r", skipped: "holds commits upstream lacks" }, 3_000).level).toEqual({ state: "off", reason: "holds commits upstream lacks" });
  });

  test("a ship, a rebase or an unreadable HEAD mid-episode shows the checkout off but keeps the episode; a lasting skip ends it", () => {
    const told: CheckoutTold[] = [{ at: 2_000, files: 1, to: "session", conversation_id: "conv_a" }];
    const stuck = nextLevel({}, refused("/r", ["a.ts"]), 1_000).state;
    const asked = { ...stuck, stuck: { ...stuck.stuck!, told } };
    for (const skipped of ["a ship is running", "a rebase or merge is in progress", "HEAD or its upstream could not be read"]) {
      const paused = nextLevel(asked, { root: "/r", skipped }, 3_000);
      expect(paused.level).toEqual({ state: "off", reason: skipped });
      // The same files refused after it: the episode it paused, its start and who it told, not a new one.
      expect(nextLevel(paused.state, refused("/r", ["a.ts"]), 4_000).level).toMatchObject({ state: "stuck", since: 1_000, told });
    }
    for (const skipped of ["level not enabled", "a worktree", "not on main", "holds commits upstream lacks"]) {
      const ended = nextLevel(asked, { root: "/r", skipped }, 3_000);
      expect(ended.state.stuck).toBeUndefined();
      expect(nextLevel(ended.state, refused("/r", ["a.ts"]), 4_000).level).toMatchObject({ since: 4_000, told: [] });
    }
  });
});

describe("uncommitted work by the session that wrote it", () => {
  test("grouped by writer, newest write first, with live state; the rest unattributed; lists capped", () => {
    const now = 100 * MIN;
    const working = session("w", { status: "working", lastActivity: now - MIN, edits: new Map([["a.ts", 5], ["b.ts", 9]]) });
    const idle = session("i", { lastActivity: now - 10 * MIN, edits: new Map([["c.ts", 1]]) });
    const done = session("d", { lastActivity: now - 90 * MIN, edits: new Map(Array.from({ length: 30 }, (_, i) => [`many/${i}.ts`, i] as [string, number])) });
    const owners = new Map<string, SessionEdits>([["a.ts", working], ["b.ts", working], ["c.ts", idle], ...[...done.edits.keys()].map((p) => [p, done] as [string, SessionEdits])]);
    const paths = ["a.ts", "b.ts", "c.ts", ...done.edits.keys(), "person-wrote.md"];
    const u = groupUncommitted(paths, { owners }, now);
    expect(u.total).toBe(34);
    expect(u.sessions.map((s) => [s.session_id, s.state])).toEqual([["w", "working"], ["i", "idle"], ["d", "finished"]]);
    expect(u.sessions[0].paths).toEqual(["b.ts", "a.ts"]);
    expect(u.sessions[2]).toMatchObject({ conversation_id: "conv_d", more: 30 - CHECKOUT_PATHS_MAX });
    expect(u.sessions[2].paths).toHaveLength(CHECKOUT_PATHS_MAX);
    expect(u.unattributed).toEqual(["person-wrote.md"]);
  });
});

describe("a stuck level tells each writer about its own files, once", () => {
  const files = Array.from({ length: 123 }, (_, i) => `pkg/f${String(i).padStart(3, "0")}.ts`);
  const level = (told: CheckoutTold[] = []): Extract<CheckoutLevel, { state: "stuck" }> => ({ state: "stuck", files, reason: "123 file(s) changed here and in abc123456 without a clean merge", since: Date.UTC(2026, 10, 22, 4, 27), told });
  const report = { path: "/work/app", upstream: "origin/main", behind: 828, repository: "acme/app", device_id: "dev-1" } as any;
  // No checkout on disk: each merge file comes back as an instruction, never a throw.
  const held = { gitDir: tmp("level-gitdir-"), from: "f".repeat(40), to: "a".repeat(40) };
  // A wrote 100 of the files, B 20, and 3 have no session.
  const a = session("a");
  const b = session("b");
  const owners = new Map<string, SessionEdits>([...files.slice(0, 100).map((f) => [f, a] as [string, SessionEdits]), ...files.slice(100, 120).map((f) => [f, b] as [string, SessionEdits])]);

  test("the files are grouped by the session that last wrote each; the rest have nobody", () => {
    const g = conflictGroups(files, { owners });
    expect([...g.writers].map(([c, f]) => [c, f.length])).toEqual([["conv_a", 100], ["conv_b", 20]]);
    expect(g.nobody).toEqual(files.slice(120));
  });

  test("each writer hears only of its files, briefly, as a machine wake with a list of exactly them; the rest go to one finding", async () => {
    const dir = tmp("level-asks-");
    const posts: Array<[string, any]> = [];
    const sends: Array<{ to: string; body: string; clientId: string }> = [];
    const deps = { post: async (p: string, x: any) => { posts.push([p, structuredClone(x)]); return {}; }, sendBrief: async (to: string, body: string, clientId: string) => { sends.push({ to, body, clientId }); return "sent" as const; } };
    const out = await tellWriters(deps, report, level(), { owners }, held, { host: "laptop", now: 7, dir });
    expect(out).toMatchObject({ told: [{ at: 7, files: 100, to: "session", conversation_id: "conv_a" }, { at: 7, files: 20, to: "session", conversation_id: "conv_b" }, { at: 7, files: 3, to: "finding" }], unreachable: [], failed: [] });
    expect(Object.fromEntries(Object.entries(out.toldFiles).map(([who, f]) => [who, f.length]))).toEqual({ conv_a: 100, conv_b: 20, "": 3 });
    expect(sends.map((s) => s.to)).toEqual(["conv_a", "conv_b"]);
    // Never a person's message: the sessions are reached through the machine wake alone.
    expect(posts.map(([p]) => p)).toEqual(["/cli/signal/add"]);
    const toA = sends[0].body;
    expect(toA.split("\n").slice(0, 2)).toEqual(['<session-message from="codecast" name="level sweep">', "app on laptop: 100 of your files conflict with origin/main"]);
    expect(toA).toContain("+92 more");
    expect(toA).toContain("The other 23 conflicting files belong to other sessions, which are told separately: leave them alone.");
    expect(toA).toContain("Never run git pull, merge, rebase, stash, checkout, restore, reset or commit in this shared checkout");
    // One way out: no set-aside patch, no checkout of the files.
    expect(toA).not.toContain("pathspec-from-file");
    expect(toA).not.toContain(".patch");
    // Short: eight paths inline, never one of B's or the unwritten ones, never the whole list.
    expect(toA.length).toBeLessThan(3_000);
    expect(files.filter((f) => toA.includes(f))).toEqual(files.slice(0, 8));
    const list = toA.match(/The full list: (\S+)/)![1];
    expect(fs.readFileSync(list, "utf-8").trim().split("\n")).toEqual(files.slice(0, 100));
    expect(sends[1].body).toContain("20 of your files");
    expect(posts[0][1]).toMatchObject({ source: "level", project_path: "/work/app", title: "app on laptop: 3 files no session wrote conflict with origin/main" });
  });

  test("a writer told of some of its files hears again only about a file it was not told of, under a new ask id; so does the finding", async () => {
    const dir = tmp("level-asks-");
    const sends: Array<{ to: string; clientId: string }> = [];
    const findings: string[] = [];
    const deps = { post: async (_p: string, x: any) => { findings.push(x.fingerprint); return {}; }, sendBrief: async (to: string, _body: string, clientId: string) => { sends.push({ to, clientId }); return "sent" as const; } };
    const told: CheckoutTold[] = [{ at: 1, files: 99, to: "session", conversation_id: "conv_a" }, { at: 1, files: 20, to: "session", conversation_id: "conv_b" }, { at: 1, files: 2, to: "finding" }];
    // A was told of all but its last file, B of all of its, the finding of two of the three.
    const toldAbout = { conv_a: files.slice(0, 99), conv_b: files.slice(100, 120), "": files.slice(120, 122) };
    const out = await tellWriters(deps, report, level(told), { owners }, held, { dir, toldAbout });
    expect(sends.map((x) => x.to)).toEqual(["conv_a"]);
    expect(findings).toHaveLength(1);
    expect(out.toldFiles).toEqual({ conv_a: files.slice(0, 100), "": files.slice(120) });
    // Told of everything it holds now: nothing again.
    const again = await tellWriters(deps, report, level(told), { owners }, held, { dir, toldAbout: { ...toldAbout, ...out.toldFiles } });
    expect(again.told).toEqual([]);
    // Only the files past their grace are asked about, and those name the ask: a later ask about more is a new id.
    await tellWriters(deps, report, level(), { owners }, held, { dir, due: files.slice(0, 50) });
    expect(sends[1].to).toBe("conv_a");
    expect(sends[1].clientId).not.toBe(sends[0].clientId);
  });

  test("once per episode per writer: a writer already told, by this daemon or an earlier one, or out of reach, hears nothing again", async () => {
    const dir = tmp("level-asks-");
    const sent: string[] = [];
    const deps = { post: async () => { sent.push("finding"); return {}; }, sendBrief: async (to: string) => { sent.push(to); return "sent" as const; } };
    expect((await tellWriters(deps, report, level([{ at: 1, files: 100, to: "session", conversation_id: "conv_a" }]), { owners }, held, { dir })).told).toHaveLength(2);
    expect(sent).toEqual(["conv_b", "finding"]);
    sent.length = 0;
    const all: CheckoutTold[] = [{ at: 1, files: 100, to: "session", conversation_id: "conv_a" }, { at: 1, files: 20, to: "session", conversation_id: "conv_b" }, { at: 1, files: 3, to: "finding" }];
    expect((await tellWriters(deps, report, level(all), { owners }, held, { dir })).told).toEqual([]);
    expect(sent).toEqual([]);
    // A writer the server refused for good is skipped for the rest of the episode.
    expect((await tellWriters(deps, report, level(all.slice(1)), { owners }, held, { dir, skip: ["conv_a"] })).told).toEqual([]);
    expect(sent).toEqual([]);
    // An earlier daemon's single ask (`filed`) counts as that writer told.
    const legacy = nextLevel({ stuck: { key: [...files].sort().join("\n"), files, reason: "r", since: 1, filed: { at: 1, to: "session", conversation_id: "conv_a" } } as any }, refused("/r", files), 2);
    expect(legacy.level).toMatchObject({ state: "stuck", since: 1, told: [{ to: "session", conversation_id: "conv_a", files: 0 }] });
  });

  test("a refused send is not told; a teammate's session comes back unreachable; a finding that failed to file is filed again", async () => {
    const dir = tmp("level-asks-");
    const deps = {
      post: async () => { throw new Error("offline"); },
      sendBrief: async (to: string) => (to === "conv_a" ? "failed" as const : "unreachable" as const),
    };
    const out = await tellWriters(deps, report, level(), { owners }, held, { dir });
    expect(out.told).toEqual([]);
    expect(out.unreachable).toEqual(["conv_b"]);
    expect(out.failed).toEqual([{ who: "conv_a", why: "the send failed" }, { who: "", why: "offline" }]);
  });
});

describe("reporting a machine's checkouts", () => {
  const sh = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const repo = () => {
    const origin = tmp("checkout-origin-");
    sh(origin, "init", "-q", "--bare", "-b", "main");
    const root = fs.realpathSync(tmp("checkout-clone-"));
    sh(root, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, "a.ts"), "one\n");
    fs.mkdirSync(path.join(root, ".codecast"));
    fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), "[ship]\nlevel = true\n");
    sh(root, "add", ".");
    sh(root, "commit", "-q", "-m", "init");
    sh(root, "remote", "add", "origin", origin);
    sh(root, "push", "-q", "origin", "main");
    sh(root, "fetch", "-q", "origin");
    sh(root, "remote", "set-head", "origin", "main");
    return root;
  };
  // Another clone pushes `content` to `file` on origin/main: an edit of the same file here then no longer merges.
  const pushUpstream = (root: string, file: string, content: string) => {
    const other = tmp("checkout-other-");
    sh(other, "clone", "-q", sh(root, "remote", "get-url", "origin"), ".");
    fs.writeFileSync(path.join(other, file), content);
    sh(other, "add", ".");
    sh(other, "commit", "-q", "-m", `upstream ${file}`);
    sh(other, "push", "-q", "origin", "main");
    fs.rmSync(other, { recursive: true, force: true });
  };
  const noStanding = async () => null;

  test("a checkout is sent when it changes, not every pass; the stuck ask goes once past 30 minutes; a removed checkout is gone", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const posts: Array<[string, any]> = [];
    const post = async (p: string, b: any) => { posts.push([p, structuredClone(b)]); return {}; };
    const deps = { post, sendBrief: neverSend, deviceId: "dev-1", repositoryOf: () => "Acme/App", stateFile: path.join(configDir, "state-1.json"), host: "laptop", askDir: configDir };
    const t0 = 1_000_000;
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 });
    const first = posts.filter(([p]) => p === "/cli/checkouts/report");
    expect(first).toHaveLength(1);
    const sentReport = first[0][1].reports[0];
    expect(sentReport).toMatchObject({ repository: "acme/app", device_id: "dev-1", path: root, branch: "main", upstream: "origin/main", ahead: 0, behind: 0, level: { state: "stuck", files: ["a.ts"], since: t0, told: [] } });
    expect(sentReport.uncommitted).toEqual({ total: 1, sessions: [], unattributed: ["a.ts"], unattributed_more: 0 });

    // The same state a minute later: nothing sent, nothing filed.
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 + MIN });
    expect(posts).toHaveLength(1);

    // Past 30 minutes on the same file: one ask (no writer session here: a finding), and the report says it went.
    await reportCheckouts([refused(root, ["a.ts"], "b".repeat(40), head)], { ...deps, now: t0 + LEVEL_STUCK_FILE_MS + MIN });
    expect(posts.map(([p]) => p)).toEqual(["/cli/checkouts/report", "/cli/signal/add", "/cli/checkouts/report"]);
    expect(posts[2][1].reports[0].level).toMatchObject({ since: t0, told: [{ at: t0 + LEVEL_STUCK_FILE_MS + MIN, files: 1, to: "finding" }] });
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 + 2 * LEVEL_STUCK_FILE_MS });
    expect(posts.filter(([p]) => p === "/cli/signal/add")).toHaveLength(1);

    fs.rmSync(root, { recursive: true, force: true });
    await reportCheckouts([], { ...deps, now: t0 + 3 * LEVEL_STUCK_FILE_MS });
    expect(posts[posts.length - 1]).toEqual(["/cli/checkouts/report", { device_id: "dev-1", reports: [], gone: [root] }]);
  });

  test("a file that joins a long hold waits its own 30 minutes, then is asked about; the hold's first ask is not repeated", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    for (const f of ["a.ts", "e.ts"]) fs.writeFileSync(path.join(root, f), "edited\n");
    const findings: string[] = [];
    const post = async (p: string, b: any) => { if (p === "/cli/signal/add") findings.push(b.detail_md); return {}; };
    const deps = { post, sendBrief: neverSend, deviceId: "dev-8", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-8.json"), host: "laptop", askDir: configDir };
    const t0 = 1_000_000;
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 });
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 + LEVEL_STUCK_FILE_MS + MIN });
    expect(findings).toHaveLength(1);
    // e.ts joins the hold 40 minutes in: inside its own grace nobody hears of it.
    const joined = t0 + 40 * MIN;
    await reportCheckouts([refused(root, ["a.ts", "e.ts"], undefined, head)], { ...deps, now: joined });
    await reportCheckouts([refused(root, ["a.ts", "e.ts"], undefined, head)], { ...deps, now: joined + LEVEL_STUCK_FILE_MS - MIN });
    expect(findings).toHaveLength(1);
    await reportCheckouts([refused(root, ["a.ts", "e.ts"], undefined, head)], { ...deps, now: joined + LEVEL_STUCK_FILE_MS + MIN });
    expect(findings).toHaveLength(2);
    expect(findings[1]).toContain("e.ts");
    await reportCheckouts([refused(root, ["a.ts", "e.ts"], undefined, head)], { ...deps, now: joined + 2 * LEVEL_STUCK_FILE_MS });
    expect(findings).toHaveLength(2);
  });

  test("a stuck level whose HEAD moved off the level's base (a raced level, a local commit) asks nobody", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const posts: string[] = [];
    const deps = { post: async (p: string) => { posts.push(p); return {}; }, sendBrief: neverSend, deviceId: "dev-5", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-5.json"), askDir: configDir };
    await reportCheckouts([refused(root, ["a.ts"])], { ...deps, now: 1 });
    await reportCheckouts([refused(root, ["a.ts"])], { ...deps, now: 2 + LEVEL_STUCK_FILE_MS });
    expect(posts.filter((p) => p !== "/cli/checkouts/report")).toEqual([]);
  });

  test("held past an hour, an agent is started in the checkout to clear it, nested under the file's writer and with no card to a person; a start that failed is tried again later", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's a.ts\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited a.ts\n");
    const transcript = path.join(configDir, "owner-writer.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, "a.ts") } }] } }) + "\n");
    updateSyncRecord(transcript, { conversationId: "conv_owner_writer" });
    const spawns: any[] = [];
    const paths: string[] = [];
    let refuse = true;
    const deps = {
      post: async (p: string, b: any) => {
        paths.push(p);
        if (p !== "/cli/spawn") return {};
        if (refuse) { refuse = false; throw new Error("the server is down"); }
        spawns.push(structuredClone(b));
        return { conversation_id: "conv_clearer", short_id: "jx1" };
      },
      sendBrief: async () => "sent" as const,
      deviceId: "dev-9", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-9.json"), host: "laptop", askDir: configDir,
      standingParent: noStanding,
    };
    const outcome = refused(root, ["a.ts"], undefined, head);
    const t0 = Date.now() - LEVEL_OWNER_MS - 2 * MIN;
    await reportCheckouts([outcome], { ...deps, now: t0 });
    // Past the writers' grace but inside the hour: the writer hears, no agent starts.
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_STUCK_FILE_MS + MIN });
    expect(spawns).toEqual([]);

    // Past the hour the first start fails, and it is not tried again inside its backoff.
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_OWNER_MS });
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_OWNER_MS + MIN / 2 });
    expect(spawns).toEqual([]);
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_OWNER_MS + 2 * MIN });
    expect(spawns).toHaveLength(1);
    const spawn = spawns[0];
    // A worker under the writer's session on this machine, in the checkout; nobody is asked.
    expect(spawn.parent_session).toBe("conv_owner_writer");
    // Born stashed: a writer that finished ages out of the inbox, and a worker whose parent is gone stands alone there.
    expect(spawn.stashed).toBe(true);
    expect(spawn.device).toBe("dev-9");
    expect(spawn.project_path).toBe(root);
    expect(paths).not.toContain("/cli/decide");
    const brief: string = spawn.prompt;
    expect(brief).toContain(`cast land level --checkout ${root}`);
    expect(brief).toContain("save the edit first");
    // It saves and takes main's version without moving the checkout other sessions work in.
    expect(brief).toContain("never move it: no git switch, checkout, stash, reset, commit or add there");
    expect(brief).toContain(`git -C ${root} show origin/main:<file> > ${root}/<file>`);
    const list = brief.match(/all listed in (\S+)\)/)?.[1] ?? "";
    expect(fs.readFileSync(list, "utf-8")).toBe("a.ts\n");

    // Once an episode.
    await reportCheckouts([outcome], { ...deps, now: t0 + 2 * LEVEL_OWNER_MS });
    expect(spawns).toHaveLength(1);
  });

  test("a checkout no reachable session wrote still gets its clearing agent, under the newest session that worked there; with none it says so once and looks again later", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's a.ts\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited by a session long gone\n");
    const spawns: any[] = [];
    const lines: string[] = [];
    let newest: string | null = "gone-soon";
    let refuse = true;
    const deps = {
      post: async (p: string, b: any) => {
        if (p !== "/cli/spawn") return {};
        if (refuse) { refuse = false; throw new Error("the server is down"); }
        spawns.push(structuredClone(b));
        return { short_id: "jx2" };
      },
      sendBrief: async () => "sent" as const,
      deviceId: "dev-10", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-10.json"), host: "box", askDir: configDir,
      newestSession: () => newest, log: (l: string) => lines.push(l), standingParent: noStanding,
    };
    const outcome = refused(root, ["a.ts"], undefined, head);
    const t0 = Date.now() - LEVEL_OWNER_MS - 2 * MIN;
    await reportCheckouts([outcome], { ...deps, now: t0 });
    // A failed start first, then nobody left to nest under: that is still said, and once.
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_OWNER_MS });
    newest = null;
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_OWNER_MS + 2 * MIN });
    await reportCheckouts([outcome], { ...deps, now: t0 + LEVEL_OWNER_MS + 10 * MIN });
    expect(spawns).toEqual([]);
    expect(lines.filter((l) => l.includes("could not start an agent to clear it: the server is down"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("no session on this machine worked in it to start a clearing agent under"))).toHaveLength(1);

    newest = "machine-newest";
    await reportCheckouts([outcome], { ...deps, now: t0 + 3 * LEVEL_OWNER_MS });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ parent_session: "machine-newest", device: "dev-10", project_path: root });
  });

  // ct-112030: three of four clearing agents on one checkout started after the conflict had cleared, found nothing to
  // do, and sat in a person's inbox. The start reads the level again first, and the agent works for a standing session.
  const holdAnHour = async (root: string, deps: Parameters<typeof reportCheckouts>[1]) => {
    const head = sh(root, "rev-parse", "HEAD");
    const t0 = Date.now() - LEVEL_OWNER_MS - 2 * MIN;
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 });
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 + LEVEL_OWNER_MS + MIN });
  };

  test("a level that cleared before its clearing agent was due starts none, and the sweep says why", async () => {
    // The sweep saw a.ts held; by the start the edit matches main (it shipped), so the checkout levels cleanly.
    const root = repo();
    pushUpstream(root, "a.ts", "shipped\n");
    fs.writeFileSync(path.join(root, "a.ts"), "shipped\n");
    const spawns: any[] = [];
    const lines: string[] = [];
    const post = async (p: string, b: any) => { if (p === "/cli/spawn") spawns.push(structuredClone(b)); return {}; };
    await holdAnHour(root, { post, sendBrief: async () => "sent" as const, deviceId: "dev-11", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-11.json"), askDir: configDir, log: (l) => lines.push(l), standingParent: noStanding });
    expect(spawns).toEqual([]);
    expect(lines.filter((l) => l.includes("cleanly, so the next sweep moves it when its clearing agent was due; started none"))).toHaveLength(1);
  });

  test("the recheck fetches and moves nothing: a checkout already level, one that levels cleanly, and one still held", async () => {
    const root = repo();
    expect(await recheckHeld(root)).toEqual({ why: "it is level with its upstream now" });
    // Upstream moved, the edit here is elsewhere: a clean level the dry run only reports.
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "b.ts", "new\n");
    fs.writeFileSync(path.join(root, "a.ts"), "mine\n");
    const clean = await recheckHeld(root);
    expect("why" in clean && clean.why).toContain("cleanly");
    expect(sh(root, "rev-parse", "HEAD")).toBe(head);
    expect(fs.existsSync(path.join(root, "b.ts"))).toBe(false);
    pushUpstream(root, "a.ts", "theirs\n");
    expect(await recheckHeld(root)).toEqual({ held: ["a.ts"] });
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("mine\n");
  });

  test("the clearing agent works for the standing session, is told only of the files still held, and pins itself done", async () => {
    const root = repo();
    pushUpstream(root, "a.ts", "main's a.ts\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited a.ts\n");
    const spawns: any[] = [];
    const lines: string[] = [];
    const post = async (p: string, b: any) => { if (p === "/cli/spawn") { spawns.push(structuredClone(b)); return { short_id: "jx3" }; } return {}; };
    // The sweep saw two files held; by the start e.ts had cleared.
    const head = sh(root, "rev-parse", "HEAD");
    const t0 = Date.now() - LEVEL_OWNER_MS - 2 * MIN;
    const deps = { post, sendBrief: async () => "sent" as const, deviceId: "dev-12", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-12.json"), askDir: configDir, log: (l: string) => lines.push(l), newestSession: () => "a-finished-writer", standingParent: async () => ({ session: "conv_standing", role: "@head-of-people" }) };
    await reportCheckouts([refused(root, ["a.ts", "e.ts"], undefined, head)], { ...deps, now: t0 });
    await reportCheckouts([refused(root, ["a.ts", "e.ts"], undefined, head)], { ...deps, now: t0 + LEVEL_OWNER_MS + MIN });
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({ parent_session: "conv_standing", stashed: true, project_path: root });
    const brief: string = spawns[0].prompt;
    expect(brief).toContain("one file holds");
    expect(fs.readFileSync(brief.match(/all listed in (\S+)\)/)![1], "utf-8")).toBe("a.ts\n");
    expect(brief).toContain("your last step is `cast state --status done");
    expect(lines.some((l) => l.includes("started an agent to clear it (jx3), a worker of @head-of-people"))).toBe(true);
  });

  test("a standing session the server refuses as a parent (a seat adopted a teammate's session) leaves the agent with the writer", async () => {
    const root = repo();
    pushUpstream(root, "a.ts", "main's a.ts\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited a.ts\n");
    const spawns: any[] = [];
    const lines: string[] = [];
    const post = async (p: string, b: any) => {
      if (p !== "/cli/spawn") return {};
      spawns.push(structuredClone(b));
      if (b.parent_session === "conv_standing") throw new Error(`Uncaught Error: Parent session "conv_standing" not found among your sessions`);
      return { short_id: "jx4" };
    };
    const head = sh(root, "rev-parse", "HEAD");
    const t0 = Date.now() - LEVEL_OWNER_MS - 2 * MIN;
    const deps = { post, sendBrief: async () => "sent" as const, deviceId: "dev-13", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-13.json"), askDir: configDir, log: (l: string) => lines.push(l), newestSession: () => "a-finished-writer", standingParent: async () => ({ session: "conv_standing", role: "@head-of-people" }) };
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 });
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0 + LEVEL_OWNER_MS + MIN });
    expect(spawns.map((s) => s.parent_session)).toEqual(["conv_standing", "a-finished-writer"]);
    expect(lines.some((l) => l.includes("started an agent to clear it (jx4), a worker of a-finished-writer"))).toBe(true);
  });

  test("a refused writer gives way to the next one, named by its conversation; any other failure stops, since that start may have gone through", async () => {
    const root = repo();
    const report = { repository: "acme/app", device_id: "dev-14", path: root, upstream: "origin/main", uncommitted: { sessions: [] } } as any;
    const level = { state: "stuck", since: 0, files: ["a.ts", "b.ts"], reason: "", told: [] } as any;
    const owners = new Map([["a.ts", session("never-synced", { conversationId: null, lastActivity: 2 })], ["b.ts", session("older", { lastActivity: 1 })]]);
    const start = async (why: string, refuse: string[]) => {
      const tried: string[] = [];
      const post = async (_: string, b: any) => {
        tried.push(b.parent_session);
        if (refuse.includes(b.parent_session)) throw new Error(why);
        return { short_id: "jx5" };
      };
      const got = await startClearer(post, report, level, { owners }, { dir: configDir, newestSession: () => "conv_newest", standingParent: async () => null }).catch((e) => (e as Error).message);
      return { tried, got };
    };
    const refusal = `Uncaught Error: Parent session "x" not found among your sessions`;
    expect(await start(refusal, ["never-synced"])).toEqual({ tried: ["never-synced", "conv_older"], got: { agent: "jx5", parent: "conv_older" } });
    expect(await start(refusal, ["never-synced", "conv_older", "conv_newest"])).toEqual({ tried: ["never-synced", "conv_older", "conv_newest"], got: refusal });
    expect(await start("fetch failed", ["never-synced"])).toEqual({ tried: ["never-synced"], got: "fetch failed" });
    // A standing session that also worked in the checkout is still named by its role.
    const both = await startClearer(async () => ({ short_id: "jx6" }), report, level, { owners }, { dir: configDir, newestSession: () => "conv_standing", standingParent: async () => ({ session: "conv_standing", role: "@people" }) });
    expect(both).toEqual({ agent: "jx6", parent: "@people" });
  });

  test("the standing session is the whole-workspace role's, in the checkout's workspace, and only one this machine's person hosts", async () => {
    const root = repo();
    const reads: Array<[string, any]> = [];
    let hop: Record<string, unknown> = { _id: "r1", handle: "head-of-people", host_user_id: "u-me", scope: { project_ids: [], plan_ids: [] }, standing: { conversation_id: "conv_hop" } };
    const post = async (p: string, b: any) => {
      reads.push([p, structuredClone(b)]);
      if (p === "/cli/teams/projects") return { projects: [{ path: root, team_id: "team-1" }], mappings: [] };
      if (p === "/cli/org/roles") return {
        people: [{ user_id: "u-other" }, { user_id: "u-me", is_me: true }],
        roles: [
          { _id: "r2", handle: "eng", host_user_id: "u-me", scope: { project_ids: ["p1"], plan_ids: [] }, standing: { conversation_id: "conv_eng" } },
          hop,
        ],
      };
      return {};
    };
    expect(await standingParentFor(post, root)).toEqual({ session: "conv_hop", role: "@head-of-people" });
    expect(reads.find(([p]) => p === "/cli/org/roles")?.[1]).toEqual({ team_id: "team-1" });
    // Hosted by a teammate, the server would refuse it as a parent: none, and the agent nests as before.
    hop = { ...hop, host_user_id: "u-other" };
    expect(await standingParentFor(post, root)).toBe(null);
    hop = { ...hop, host_user_id: "u-me", standing: null };
    expect(await standingParentFor(post, root)).toBe(null);
  });

  test("the fallback session is the newest that worked in the checkout, its subfolders or its worktrees, never one elsewhere on the machine", () => {
    const root = path.join(configDir, "fallback-repo");
    const name = root.replace(/[^a-zA-Z0-9]/g, "-");
    // A transcript's project dir is named from its folder; its lines record the folder itself.
    const seed = (cwd: string, id: string, at: number, dir = cwd.replace(/[^a-zA-Z0-9]/g, "-")) => {
      const file = path.join(configDir, "projects", dir, `${id}.jsonl`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ type: "summary" })}\n${JSON.stringify({ type: "user", cwd })}\n`);
      updateSyncRecord(file, { conversationId: `conv_${id}`, lastSyncedAt: at });
    };
    const t = Date.now();
    seed("/home/me/notes", "elsewhere-newest", t + 9);
    seed(`${root}2`, "sibling-folder", t + 8);
    // A sibling repository whose name starts with the checkout's (~/code/sit-data beside ~/code/sit) shares its prefix.
    seed(`${root}-data`, "sibling-repo", t + 7);
    seed(root, "a-subagent", t + 6, path.join(name, "parent-of-sub", "subagents"));
    expect(newestSessionOnMachine(root)).toBe(null);
    seed(root, "in-the-checkout", t + 1);
    expect(newestSessionOnMachine(root)).toBe("conv_in-the-checkout");
    seed(path.join(root, ".codecast", "worktrees", "fix"), "in-a-worktree", t + 2);
    expect(newestSessionOnMachine(root)).toBe("conv_in-a-worktree");
    seed(path.join(root, "outreach"), "in-a-subfolder", t + 3);
    expect(newestSessionOnMachine(root)).toBe("conv_in-a-subfolder");
  });

  test("past the grace, each writer gets one machine-wake brief about its own files with their merge files, the rest one finding; a failed send is asked again with the same client id", async () => {
    const root = repo();
    for (const f of ["b.ts", "c.ts"]) fs.writeFileSync(path.join(root, f), "one\n");
    sh(root, "add", ".");
    sh(root, "commit", "-q", "-m", "b and c");
    sh(root, "push", "-q", "origin", "main");
    const head = sh(root, "rev-parse", "HEAD");
    // Upstream rewrites the line each file's writer is editing here.
    const other = fs.realpathSync(tmp("checkout-other-"));
    sh(other, "clone", "-q", sh(root, "remote", "get-url", "origin"), ".");
    for (const f of ["a.ts", "b.ts", "c.ts"]) fs.writeFileSync(path.join(other, f), "upstream\n");
    sh(other, "commit", "-qam", "Rewrite the first line upstream");
    sh(other, "push", "-q", "origin", "main");
    sh(root, "fetch", "-q", "origin");
    const up = sh(root, "rev-parse", "origin/main");
    for (const f of ["a.ts", "b.ts", "c.ts"]) fs.writeFileSync(path.join(root, f), `edited ${f}\n`);
    // Session A wrote a.ts, session B b.ts; nobody wrote c.ts.
    for (const [who, file] of [["a", "a.ts"], ["b", "b.ts"]]) {
      const transcript = path.join(configDir, `writer-${who}.jsonl`);
      fs.writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, file) } }] } }) + "\n");
      updateSyncRecord(transcript, { conversationId: `conv_${who}` });
    }
    const posts: Array<[string, any]> = [];
    const sends: Array<{ to: string; body: string; clientId: string }> = [];
    const bReplies: Array<"failed" | "sent"> = ["failed", "sent"];
    const deps = {
      post: async (p: string, b: any) => { posts.push([p, structuredClone(b)]); return {}; },
      sendBrief: async (to: string, body: string, clientId: string) => { sends.push({ to, body, clientId }); return to === "conv_b" ? bReplies.shift()! : "sent" as const; },
      deviceId: "dev-6", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-6.json"), host: "laptop", askDir: configDir,
    };
    const outcome = refused(root, ["a.ts", "b.ts", "c.ts"], up, head);
    const lastReport = () => posts.filter(([p]) => p === "/cli/checkouts/report").pop()![1].reports[0];

    // Inside the grace: nobody hears.
    await reportCheckouts([outcome], { ...deps, now: Date.now() - LEVEL_STUCK_FILE_MS - 2 * MIN });
    expect(sends).toEqual([]);
    expect(posts.map(([p]) => p)).toEqual(["/cli/checkouts/report"]);

    // Past it: A and B are each sent one brief (B's fails), c.ts goes to one finding; only who heard is told.
    await reportCheckouts([outcome], { ...deps, now: Date.now() });
    expect(sends.map((s) => s.to).sort()).toEqual(["conv_a", "conv_b"]);
    const toA = sends.find((s) => s.to === "conv_a")!;
    expect(toA.body).toStartWith('<session-message from="codecast" name="level sweep">');
    expect(toA.body).toContain("1 of your files conflicts with origin/main");
    expect(toA.body).toContain("  a.ts");
    expect(toA.body).not.toContain("b.ts");
    expect(toA.body).not.toContain("c.ts");
    expect(toA.body).toContain("Rewrite the first line upstream");
    const merges = path.join(root, ".git", "codecast", "level-conflicts");
    expect(toA.body).toContain(`${merges}/<file>`);
    expect(fs.readFileSync(path.join(merges, "a.ts"), "utf-8")).toBe(`<<<<<<< yours\nedited a.ts\n=======\nupstream\n>>>>>>> upstream ${up.slice(0, 9)}\n`);
    expect(fs.readFileSync(path.join(merges, "b.ts"), "utf-8")).toContain("edited b.ts");
    const findings = posts.filter(([p]) => p === "/cli/signal/add");
    expect(findings).toHaveLength(1);
    expect(findings[0][1].detail_md).toContain("  c.ts");
    expect(lastReport().level.told).toEqual([expect.objectContaining({ to: "session", conversation_id: "conv_a", files: 1 }), expect.objectContaining({ to: "finding", files: 1 })]);

    // The id the pipeline page's ask uses too, so a writer told there is not told again here.
    const since = lastReport().level.since;
    expect(toA.clientId).toBe(levelAskClientId({ device_id: "dev-6", path: root, files: ["a.ts", "b.ts", "c.ts"], since, conversation: "conv_a" }));

    // B starts resolving its merge file before the retry: the same upstream, so the retry leaves it alone.
    fs.writeFileSync(path.join(merges, "b.ts"), "resolved by hand\n");
    // Inside B's one-minute backoff nobody is asked; past it, B is asked again with the same client id, and nobody else.
    const failedId = sends.find((s) => s.to === "conv_b")!.clientId;
    await reportCheckouts([outcome], { ...deps, now: Date.now() });
    expect(sends).toHaveLength(2);
    await reportCheckouts([outcome], { ...deps, now: Date.now() + MIN });
    expect(sends.map((s) => s.to).sort()).toEqual(["conv_a", "conv_b", "conv_b"]);
    expect(sends[2].clientId).toBe(failedId);
    expect(sends[2].clientId).toMatch(/^level-told:/);
    expect(fs.readFileSync(path.join(merges, "b.ts"), "utf-8")).toBe("resolved by hand\n");
    expect(posts.filter(([p]) => p === "/cli/signal/add")).toHaveLength(1);
    const told = lastReport().level.told;
    expect(told.map((t: CheckoutTold) => (t.to === "session" ? t.conversation_id : "finding")).sort()).toEqual(["conv_a", "conv_b", "finding"]);

    // Everyone told: nothing more this episode.
    await reportCheckouts([outcome], { ...deps, now: Date.now() + 2 * MIN });
    expect(sends).toHaveLength(3);
    expect(posts.some(([p]) => p === "/cli/messages/send")).toBe(false);
  });

  test("a writer whose sends fail for a while is tried again on a doubling backoff, and told once a send goes through", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const transcript = path.join(configDir, "writer-cap.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, "a.ts") } }] } }) + "\n");
    updateSyncRecord(transcript, { conversationId: "conv_cap" });
    const sends: number[] = [];
    const logs: string[] = [];
    const stateFile = path.join(configDir, "state-7.json");
    // Five transient failures (an outage of a quarter hour), then the server takes it.
    let failures = 5;
    let at = 0;
    const deps = { post: async () => ({}), sendBrief: async () => { sends.push(at); return failures-- > 0 ? "failed" as const : "sent" as const; }, deviceId: "dev-7", repositoryOf: () => "acme/app", stateFile, host: "laptop", askDir: configDir, log: (l: string) => logs.push(l) };
    const outcome = refused(root, ["a.ts"], undefined, head);
    const start = Date.now();
    await reportCheckouts([outcome], { ...deps, now: start - LEVEL_STUCK_FILE_MS - 2 * MIN });
    // Sends go at minutes 0, 1, 3, 7, 15 and 31, waiting 1, 2, 4, 8 and 16 between. A pass runs at each, at the
    // minute before it is due and after the last: every pass runs git, and one a minute outlasts a slow Mac's limit.
    for (at of [0, 1, 2, 3, 6, 7, 14, 15, 30, 31, 40]) await reportCheckouts([outcome], { ...deps, now: start + at * MIN });
    expect(sends).toEqual([0, 1, 3, 7, 15, 31]);
    expect(logs.filter((l) => l.includes("could not reach conv_cap")).map((l) => l.match(/trying again in (\d+)m/)![1])).toEqual(["1", "2", "4", "8", "16"]);
    const episode = (loadCheckoutState(stateFile).roots[root] as any).stuck;
    expect(episode.told).toEqual([expect.objectContaining({ to: "session", conversation_id: "conv_cap" })]);
    expect(episode.unreachable).toEqual([]);
    expect(levelSendBackoffMs(20)).toBe(LEVEL_SEND_BACKOFF_MAX_MS);
  });

  test("dirty paths read every status: a modified first file, a rename by its new name, an untracked file", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    fs.writeFileSync(path.join(root, "b.ts"), "two\n");
    sh(root, "add", "b.ts");
    sh(root, "commit", "-q", "-m", "b");
    sh(root, "mv", "b.ts", "c.ts");
    fs.writeFileSync(path.join(root, "new.md"), "x\n");
    expect((await dirtyPaths(root)).sort()).toEqual(["a.ts", "c.ts", "new.md"]);
  });

  test("while its transcripts are still being read, a checkout names no writer and asks nobody; read through, it names and asks the writer", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const transcript = path.join(configDir, "writer.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, "a.ts") } }] } }) + "\n");
    updateSyncRecord(transcript, { conversationId: "conv_writer" });
    const posts: Array<[string, any]> = [];
    const head = sh(root, "rev-parse", "HEAD");
    const sends: string[] = [];
    const post = async (p: string, b: any) => { posts.push([p, structuredClone(b)]); return {}; };
    const deps = { post, sendBrief: async (to: string) => { sends.push(to); return "sent" as const; }, deviceId: "dev-3", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-3.json"), host: "laptop", askDir: configDir };
    const t0 = Date.now() - LEVEL_STUCK_FILE_MS - 2 * MIN;
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: t0, budgetMs: 0 });
    // Past the grace with no budget left this pass: the report says it is still reading, and nobody is asked.
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: Date.now(), budgetMs: 0 });
    const reading = posts.filter(([p]) => p === "/cli/checkouts/report").pop()![1].reports[0];
    expect(reading.uncommitted).toMatchObject({ attributing: true, sessions: [], unattributed: ["a.ts"] });
    expect(sends).toEqual([]);
    expect(posts.some(([p]) => p === "/cli/signal/add")).toBe(false);
    await reportCheckouts([refused(root, ["a.ts"], undefined, head)], { ...deps, now: Date.now() });
    const read = posts.filter(([p]) => p === "/cli/checkouts/report").pop()![1].reports[0];
    expect(read.uncommitted.attributing).toBeUndefined();
    expect(read.uncommitted.sessions.map((x: any) => x.conversation_id)).toEqual(["conv_writer"]);
    expect(sends).toEqual(["conv_writer"]);
    expect(read.level.told).toEqual([expect.objectContaining({ to: "session", conversation_id: "conv_writer", files: 1 })]);
  });

  test("a cold attribution over a large fixture never holds the event loop more than a few hundred ms at a time", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const now = Date.now();
    const turn = (n: number) => JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(n) } });
    // Commands naming other volumes and remote hosts' paths: resolving one on disk once blocked for minutes.
    const elsewhere = JSON.stringify({ type: "assistant", cwd: "/", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "cd \"/Volumes/Archive/Photos\" && find originals -type f > /private/tmp/oa.txt; cat x > /home/ubuntu/work/app/out.txt" } }] } });
    // 120 transcripts of 2 MB each, the last of them holding the write: more than one pass reads.
    for (let i = 0; i < 120; i++) {
      const lines = [...Array.from({ length: 8 }, () => turn(256 * 1024)), elsewhere];
      if (i === 119) lines.push(JSON.stringify({ type: "assistant", timestamp: new Date(now - 1000).toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, "a.ts") } }] } }));
      const file = path.join(configDir, `big-${i}.jsonl`);
      fs.writeFileSync(file, lines.join("\n") + "\n");
      updateSyncRecord(file, { conversationId: `conv_big_${i}` });
    }
    const deps = { post: async () => ({}), sendBrief: neverSend, deviceId: "dev-4", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-4.json") };
    let worst = 0;
    let last = Date.now();
    const timer = setInterval(() => { const t = Date.now(); worst = Math.max(worst, t - last); last = t; }, 5);
    let report: any = null;
    let firstPartial: boolean | null = null;
    let passes = 0;
    try {
      for (; passes < 400; passes++) {
        const posts: any[] = [];
        await reportCheckouts([{ root, skipped: "level" }], { ...deps, post: async (p: string, b: any) => { posts.push([p, b]); return {}; }, budgetMs: 20 });
        report = posts.find(([p]) => p === "/cli/checkouts/report")?.[1].reports[0] ?? report;
        firstPartial ??= !!report?.uncommitted.attributing;
        if (report && !report.uncommitted.attributing) break;
      }
    } finally {
      clearInterval(timer);
    }
    expect(report.uncommitted.attributing).toBeUndefined();
    expect(report.uncommitted.sessions.map((x: any) => x.conversation_id)).toEqual(["conv_big_119"]);
    expect(firstPartial).toBe(true);
    expect(passes).toBeGreaterThan(0);
    expect(worst).toBeLessThan(400);
  }, 120_000);

  test("a report the server did not take is sent again next pass", async () => {
    const root = repo();
    let fail = true;
    const posts: string[] = [];
    const post = async (p: string) => { posts.push(p); if (fail) throw new Error("offline"); return {}; };
    const deps = { post, sendBrief: neverSend, deviceId: "dev-2", repositoryOf: () => "acme/app", stateFile: path.join(configDir, "state-2.json") };
    await reportCheckouts([{ root, skipped: "level" }], { ...deps, now: 1 });
    fail = false;
    await reportCheckouts([{ root, skipped: "level" }], { ...deps, now: 2 });
    expect(posts).toEqual(["/cli/checkouts/report", "/cli/checkouts/report"]);
  });
});
