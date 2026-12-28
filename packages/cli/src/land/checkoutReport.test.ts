import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { CHECKOUT_PATHS_MAX, levelAskClientId, LEVEL_STUCK_FILE_MS, type CheckoutLevel, type CheckoutTold } from "@codecast/shared/contracts/checkouts";
import { conflictGroups, dirtyPaths, groupUncommitted, LEVEL_SEND_BACKOFF_MAX_MS, levelSendBackoffMs, loadCheckoutState, nextLevel, reportCheckouts, setAside, settleBy, LEVEL_UNSETTLED_MS, tellWriters } from "./checkoutReport.js";
import type { SessionEdits } from "./attribute.js";
import type { LevelResult } from "./level.js";
import { saveAside, SET_ASIDE_REF_PREFIX, tellResumed } from "./setAside.js";
import { updateSyncRecord } from "../syncLedger.js";
import { ownReservationIs } from "../test-helpers/ownReservation.js";

// What a machine reports of its checkouts, and the one ask for help a stuck level makes (ct-98780). Synthetic
// repositories and sessions only; the config dir is a temp one, so no real transcript is read.

const base = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-report-"));
const tmp = (prefix: string) => fs.mkdtempSync(path.join(base, prefix));
let configDir: string;
let savedDir: string | undefined;
beforeAll(() => { savedDir = process.env.CODECAST_DIR; configDir = tmp("checkout-config-"); process.env.CODECAST_DIR = configDir; ownReservationIs(null); });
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

  test("each writer hears only of its files, briefly, as a machine wake with a list of exactly them; files no session wrote are nobody's to ask", async () => {
    const dir = tmp("level-asks-");
    const sends: Array<{ to: string; body: string; clientId: string }> = [];
    const deps = { sendBrief: async (to: string, body: string, clientId: string) => { sends.push({ to, body, clientId }); return "sent" as const; } };
    const out = await tellWriters(deps, report, level(), { owners }, held, { host: "laptop", now: 7, dir });
    expect(out).toMatchObject({ told: [{ at: 7, files: 100, to: "session", conversation_id: "conv_a" }, { at: 7, files: 20, to: "session", conversation_id: "conv_b" }], unreachable: [], failed: [] });
    expect(Object.fromEntries(Object.entries(out.toldFiles).map(([who, f]) => [who, f.length]))).toEqual({ conv_a: 100, conv_b: 20 });
    expect(sends.map((s) => s.to)).toEqual(["conv_a", "conv_b"]);
    const toA = sends[0].body;
    expect(toA.split("\n").slice(0, 2)).toEqual(['<session-message from="codecast" name="level sweep">', "app on laptop: 100 of your files conflict with origin/main"]);
    expect(toA).toContain("+92 more");
    expect(toA).toContain("The other 23 conflicting files are not yours: leave them alone.");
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
  });

  test("a writer told of some of its files hears again only about a file it was not told of, under a new ask id", async () => {
    const dir = tmp("level-asks-");
    const sends: Array<{ to: string; clientId: string }> = [];
    const deps = { sendBrief: async (to: string, _body: string, clientId: string) => { sends.push({ to, clientId }); return "sent" as const; } };
    const told: CheckoutTold[] = [{ at: 1, files: 99, to: "session", conversation_id: "conv_a" }, { at: 1, files: 20, to: "session", conversation_id: "conv_b" }];
    // A was told of all but its last file, B of all of its.
    const toldAbout = { conv_a: files.slice(0, 99), conv_b: files.slice(100, 120) };
    const out = await tellWriters(deps, report, level(told), { owners }, held, { dir, toldAbout });
    expect(sends.map((x) => x.to)).toEqual(["conv_a"]);
    expect(out.toldFiles).toEqual({ conv_a: files.slice(0, 100) });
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
    const deps = { sendBrief: async (to: string) => { sent.push(to); return "sent" as const; } };
    expect((await tellWriters(deps, report, level([{ at: 1, files: 100, to: "session", conversation_id: "conv_a" }]), { owners }, held, { dir })).told).toHaveLength(1);
    expect(sent).toEqual(["conv_b"]);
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

  test("a refused send is not told; a teammate's session comes back unreachable", async () => {
    const dir = tmp("level-asks-");
    const deps = {
      sendBrief: async (to: string) => (to === "conv_a" ? "failed" as const : "unreachable" as const),
    };
    const out = await tellWriters(deps, report, level(), { owners }, held, { dir });
    expect(out.told).toEqual([]);
    expect(out.unreachable).toEqual(["conv_b"]);
    expect(out.failed).toEqual([{ who: "conv_a", why: "the send failed" }]);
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

  test("a checkout is sent when it changes, not every pass; a removed checkout is gone", async () => {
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

    fs.rmSync(root, { recursive: true, force: true });
    await reportCheckouts([], { ...deps, now: t0 + 3 * LEVEL_STUCK_FILE_MS });
    expect(posts[posts.length - 1]).toEqual(["/cli/checkouts/report", { device_id: "dev-1", reports: [], gone: [root] }]);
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

  // 38 agents in 11 days on one Mac each saved held edits and took main's version by hand.
  const writes = (root: string, who: string, files: string[], ago: number) => {
    const transcript = path.join(configDir, `aside-${who}.jsonl`);
    const at = Date.now() - ago;
    fs.writeFileSync(transcript, files.map((f) => JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, f) } }] } })).join("\n") + "\n");
    fs.utimesSync(transcript, at / 1000, at / 1000);
    for (const f of files) if (fs.existsSync(path.join(root, f))) fs.utimesSync(path.join(root, f), at / 1000, at / 1000);
    updateSyncRecord(transcript, { conversationId: `conv_${who}` });
    return transcript;
  };
  const harness = (id: string) => {
    const posts: Array<[string, any]> = [];
    const sends: Array<{ to: string; body: string }> = [];
    const logs: string[] = [];
    const stateFile = path.join(configDir, `state-${id}.json`);
    const deps = {
      post: async (p: string, b: any) => { posts.push([p, structuredClone(b)]); return {}; },
      sendBrief: async (to: string, body: string) => { sends.push({ to, body }); return "sent" as const; },
      deviceId: `dev-${id}`, repositoryOf: () => "acme/app", stateFile, host: "laptop", askDir: configDir, log: (l: string) => logs.push(l),
    };
    return { posts, sends, logs, stateFile, deps };
  };
  const HOUR = 60 * MIN;

  test("a finished writer's held edit is set aside with no message and no agent: the checkout levels, the edit is saved whole, and the writer hears once it comes back", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's a.ts\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited a.ts\n");
    fs.writeFileSync(path.join(root, "mine.ts"), "unrelated\n");
    const transcript = writes(root, "gone", ["a.ts"], 5 * HOUR);
    const { posts, sends, logs, stateFile, deps } = harness("aside-1");
    const outcome = refused(root, ["a.ts"], undefined, head);
    const now = Date.now();
    await reportCheckouts([outcome], { ...deps, now: now - LEVEL_STUCK_FILE_MS + MIN });
    await reportCheckouts([outcome], { ...deps, now: now });
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited a.ts\n");
    await reportCheckouts([outcome], { ...deps, now: now + 2 * MIN });

    expect(sh(root, "rev-parse", "HEAD")).toBe(sh(root, "rev-parse", "origin/main"));
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("main's a.ts\n");
    expect(sh(root, "status", "--porcelain")).toBe("?? mine.ts");
    const ref = sh(root, "for-each-ref", "--format=%(refname)", SET_ASIDE_REF_PREFIX);
    expect(sh(root, "show", `${ref}:a.ts`)).toBe("edited a.ts");
    expect(sh(root, "diff", "--name-only", `${ref}^`, ref)).toBe("a.ts");
    expect(logs.some((l) => l.includes(`setting aside a.ts (${ref})`))).toBe(true);
    expect(posts.every(([p]) => p === "/cli/checkouts/report")).toBe(true);
    expect(sends).toEqual([]);

    // Still finished an hour on: silent. Its transcript moves: one brief, once.
    await reportCheckouts([levelled(root)], { ...deps, now: now + HOUR });
    expect(sends).toEqual([]);
    fs.utimesSync(transcript, (now + 2 * HOUR) / 1000, (now + 2 * HOUR) / 1000);
    await reportCheckouts([levelled(root)], { ...deps, now: now + 2 * HOUR });
    await reportCheckouts([levelled(root)], { ...deps, now: now + 2 * HOUR + MIN });
    expect(sends.map((s) => s.to)).toEqual(["conv_gone"]);
    expect(sends[0].body).toContain("1 of your files was set aside to follow origin/main");
    expect(sends[0].body).toContain(`show ${ref}:<file>`);
    expect(loadCheckoutState(stateFile).roots[root].asides).toEqual([]);
  });

  test("a held file no session wrote is set aside too, and one finding says where it is", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's a.ts\n");
    fs.writeFileSync(path.join(root, "a.ts"), "by hand\n");
    fs.utimesSync(path.join(root, "a.ts"), Date.now() / 1000 - 7200, Date.now() / 1000 - 7200);
    const { posts, sends, deps } = harness("aside-2");
    const outcome = refused(root, ["a.ts"], undefined, head);
    await reportCheckouts([outcome], { ...deps, now: Date.now() - 31 * MIN });
    await reportCheckouts([outcome], { ...deps, now: Date.now() });
    await reportCheckouts([levelled(root)], { ...deps, now: Date.now() + MIN });
    const findings = posts.filter(([p]) => p === "/cli/signal/add");
    expect(findings).toHaveLength(1);
    expect(findings[0][1].title).toContain("1 file no session wrote was set aside to follow origin/main");
    expect(findings[0][1].detail_md).toContain("a.ts");
    expect(sends).toEqual([]);
  });

  test("while one held file's writer is around, only it is asked and nothing is set aside", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "b.ts"), "one\n");
    sh(root, "add", "."); sh(root, "commit", "-qm", "b"); sh(root, "push", "-q", "origin", "main");
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's\n");
    pushUpstream(root, "b.ts", "main's\n");
    sh(root, "fetch", "-q", "origin");
    for (const f of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(root, f), "edited\n");
    writes(root, "left", ["a.ts"], 5 * HOUR);
    writes(root, "here", ["b.ts"], MIN);
    const { sends, posts, deps } = harness("aside-3");
    const outcome = refused(root, ["a.ts", "b.ts"], sh(root, "rev-parse", "origin/main"), head);
    await reportCheckouts([outcome], { ...deps, now: Date.now() - 31 * MIN });
    await reportCheckouts([outcome], { ...deps, now: Date.now() });
    expect(sends.map((s) => s.to)).toEqual(["conv_here"]);
    expect(posts.some(([p]) => p === "/cli/signal/add")).toBe(false);
    expect(sh(root, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited\n");
    expect(sh(root, "for-each-ref", SET_ASIDE_REF_PREFIX)).toBe("");
  });

  test("a level that would still not go through leaves every file and no ref behind", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(root, "b.ts"), "mine\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    pushUpstream(root, "a.ts", "main's\n");
    pushUpstream(root, "b.ts", "main's\n");
    const out = await setAside(root, ["a.ts"], { owners: new Map() }, neverSend, Date.now());
    expect(out).toEqual({ why: expect.stringContaining("without a clean merge") });
    expect(sh(root, "rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited\n");
    expect(sh(root, "for-each-ref", SET_ASIDE_REF_PREFIX)).toBe("");
  });

  test("what is saved is what was on disk: a binary, an executable, an untracked file and a deletion, with the checkout's index untouched", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "gone.ts"), "x\n");
    sh(root, "add", "."); sh(root, "commit", "-qm", "gone");
    fs.rmSync(path.join(root, "gone.ts"));
    fs.writeFileSync(path.join(root, "a.ts"), Buffer.from([0, 255, 1, 254]));
    fs.chmodSync(path.join(root, "a.ts"), 0o755);
    fs.writeFileSync(path.join(root, "new [1].ts"), "new\n");
    const before = sh(root, "status", "--porcelain");
    const { ref, blobs } = await saveAside(root, ["a.ts", "gone.ts", "new [1].ts"]);
    expect(sh(root, "status", "--porcelain")).toBe(before);
    expect(sh(root, "diff", "--name-status", `${ref}^`, ref).split("\n")).toEqual(["M\ta.ts", "D\tgone.ts", "A\tnew [1].ts"]);
    expect(sh(root, "ls-tree", ref, "a.ts")).toContain(`100755 blob ${blobs.get("a.ts")}`);
    expect(blobs.get("a.ts")).toBe(sh(root, "hash-object", "a.ts"));
    expect(blobs.get("gone.ts")).toBeNull();
  });

  test("a writer around after a long gap in the sweeps is asked first, and keeps its edit for an hour from the ask", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const transcript = writes(root, "slept", ["a.ts"], 9 * HOUR);
    const { sends, deps } = harness("aside-4");
    const outcome = refused(root, ["a.ts"], undefined, head);
    const now = Date.now();
    const pass = async (at: number) => { fs.utimesSync(transcript, (at - MIN) / 1000, (at - MIN) / 1000); await reportCheckouts([outcome], { ...deps, now: at }); };
    await pass(now - 8 * HOUR);
    await pass(now);
    await pass(now + 59 * MIN);
    expect(sends).toHaveLength(1);
    expect(sends[0].body).toContain("1 of your files conflicts");
    expect(sends[0].body).toContain("Left unmerged for an hour, the edit is saved whole");
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited\n");
    await pass(now + HOUR);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("main's\n");
    expect(sends.map((s) => s.to)).toEqual(["conv_slept", "conv_slept"]);
    expect(sends[1].body).toContain("was set aside");
  });

  test("a writer that is asked and then stops still has the hour the ask gave it", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    const transcript = writes(root, "stops", ["a.ts"], 9 * HOUR);
    const { sends, deps } = harness("aside-8");
    const outcome = refused(root, ["a.ts"], undefined, head);
    const t0 = Date.now();
    const moved = (min: number) => fs.utimesSync(transcript, (t0 + min * MIN) / 1000, (t0 + min * MIN) / 1000);
    const pass = (min: number) => reportCheckouts([outcome], { ...deps, now: t0 + min * MIN });
    moved(0);
    await pass(0);
    moved(30);
    await pass(31);
    expect(sends).toHaveLength(1);
    // It answers the ask and ends its turn: finished by 63 min, with 28 of its 60 minutes left.
    moved(32);
    for (const min of [63, 90]) await pass(min);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited\n");
    expect(sh(root, "for-each-ref", SET_ASIDE_REF_PREFIX)).toBe("");
    await pass(91);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("main's\n");
    // Nothing more is said until it comes back.
    expect(sends).toHaveLength(1);
  });

  test("a writer that takes over a second held file is asked about it too, by a server that drops a repeated id, and gets its hour", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "b.ts"), "one\n");
    sh(root, "add", "."); sh(root, "commit", "-qm", "b"); sh(root, "push", "-q", "origin", "main");
    const head = sh(root, "rev-parse", "HEAD");
    for (const f of ["a.ts", "b.ts"]) { pushUpstream(root, f, "main's\n"); fs.writeFileSync(path.join(root, f), "edited\n"); }
    const gone = writes(root, "gone", ["b.ts"], 9 * HOUR);
    const taker = writes(root, "taker", ["a.ts"], 9 * HOUR);
    const { deps } = harness("aside-9");
    // As the server does (pendingMessages): a client id it has seen is answered with the first row, and nothing is delivered.
    const ids = new Set<string>();
    const delivered: string[] = [];
    const sendBrief = async (_to: string, body: string, id: string) => { if (!ids.has(id)) delivered.push(body); ids.add(id); return "sent" as const; };
    const outcome = refused(root, ["a.ts", "b.ts"], undefined, head);
    const t0 = Date.now();
    const at = (min: number) => (t0 + min * MIN) / 1000;
    const pass = async (min: number) => {
      fs.utimesSync(taker, at(min - 1), at(min - 1));
      await reportCheckouts([outcome], { ...deps, sendBrief, now: t0 + min * MIN });
    };
    await pass(0);
    await pass(31);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("1 of your files conflicts");
    // At 40 min it writes new work into b.ts, held all along under a session that finished.
    fs.appendFileSync(taker, JSON.stringify({ type: "assistant", timestamp: new Date(t0 + 40 * MIN).toISOString(), cwd: root, message: { role: "assistant", content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(root, "b.ts") } }] } }) + "\n");
    fs.writeFileSync(path.join(root, "b.ts"), "taken over\n");
    fs.utimesSync(path.join(root, "b.ts"), at(40), at(40));
    expect(fs.existsSync(gone)).toBe(true);
    await pass(41);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]).toContain("2 of your files conflict");
    expect(delivered[1]).toContain("  b.ts");
    await pass(100);
    expect(fs.readFileSync(path.join(root, "b.ts"), "utf-8")).toBe("taken over\n");
    expect(delivered).toHaveLength(2);
    await pass(102);
    expect(fs.readFileSync(path.join(root, "b.ts"), "utf-8")).toBe("main's\n");
    expect(delivered[2]).toContain("set aside");
  });

  test("a file merged as asked that conflicts again in the same hold is asked about again, under a new id, and gets its hour from that ask", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's\n");
    for (const f of ["a.ts", "b.ts"]) fs.writeFileSync(path.join(root, f), "edited\n");
    const transcripts = [writes(root, "aa", ["a.ts"], 9 * HOUR), writes(root, "bb", ["b.ts"], 9 * HOUR)];
    const { deps } = harness("aside-7");
    const sends: Array<{ to: string; body: string; id: string }> = [];
    const sendBrief = async (to: string, body: string, id: string) => { sends.push({ to, body, id }); return "sent" as const; };
    const t0 = Date.now();
    const pass = async (min: number, files: string[]) => {
      const at = t0 + min * MIN;
      for (const t of transcripts) fs.utimesSync(t, (at - MIN) / 1000, (at - MIN) / 1000);
      await reportCheckouts([refused(root, files, undefined, head)], { ...deps, sendBrief, now: at });
    };
    const both = ["a.ts", "b.ts"];
    await pass(0, both);
    await pass(31, both);
    expect(sends.map((s) => s.to).sort()).toEqual(["conv_aa", "conv_bb"]);
    // a.ts is merged and leaves; b.ts keeps the hold; then main changes a.ts again.
    await pass(35, ["b.ts"]);
    await pass(120, both);
    await pass(151, both);
    const toA = sends.filter((s) => s.to === "conv_aa");
    expect(toA).toHaveLength(2);
    expect(toA[1].body).toContain("1 of your files conflicts");
    expect(toA[1].id).not.toBe(toA[0].id);
    expect(sends.filter((s) => s.to === "conv_bb")).toHaveLength(1);
    await pass(210, both);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited\n");
    expect(sh(root, "for-each-ref", SET_ASIDE_REF_PREFIX)).toBe("");
    await pass(211, both);
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("main's\n");
  });

  test("a hold whose transcripts are never read through takes nothing, however long, and gets one finding", async () => {
    const root = repo();
    const head = sh(root, "rev-parse", "HEAD");
    pushUpstream(root, "a.ts", "main's\n");
    fs.writeFileSync(path.join(root, "a.ts"), "edited\n");
    writes(root, "unread", ["a.ts"], 9 * HOUR);
    const { posts, sends, deps } = harness("aside-5");
    const attribute = async () => ({ owners: new Map(), sessions: [], unproven: new Map(), scanned: 1, tookMs: 1, partial: true as const });
    const outcome = refused(root, ["a.ts"], undefined, head);
    const t0 = Date.now();
    for (const at of [0, HOUR, LEVEL_UNSETTLED_MS, LEVEL_UNSETTLED_MS + HOUR]) await reportCheckouts([outcome], { ...deps, attribute, now: t0 + at });
    expect(fs.readFileSync(path.join(root, "a.ts"), "utf-8")).toBe("edited\n");
    expect(sends).toEqual([]);
    const findings = posts.filter(([p]) => p === "/cli/signal/add");
    expect(findings).toHaveLength(1);
    expect(findings[0][1].title).toContain("1 file still holds the checkout behind origin/main");
    expect(findings[0][1].detail_md).not.toContain("no session wrote");
    expect(posts.filter(([p]) => p === "/cli/checkouts/report").pop()![1].reports[0].level.told).toEqual([expect.objectContaining({ to: "finding", files: 1 })]);
  });

  test("a file something keeps writing, and a path that is a directory here, hold the checkout untouched and get one finding", async () => {
    for (const kind of ["rewritten", "directory"] as const) {
      const root = repo();
      const head = sh(root, "rev-parse", "HEAD");
      pushUpstream(root, "a.ts", "main's\n");
      const file = path.join(root, "a.ts");
      if (kind === "directory") { fs.rmSync(file); fs.mkdirSync(file); fs.writeFileSync(path.join(file, "inner"), "kept\n"); }
      else fs.writeFileSync(file, "edited\n");
      const { posts, sends, deps } = harness(`aside-6-${kind}`);
      const outcome = refused(root, ["a.ts"], undefined, head);
      const t0 = Date.now();
      for (const at of [0, HOUR, LEVEL_UNSETTLED_MS, LEVEL_UNSETTLED_MS + HOUR]) {
        const wrote = (t0 + at - (kind === "rewritten" ? MIN : 9 * HOUR)) / 1000;
        fs.utimesSync(file, wrote, wrote);
        await reportCheckouts([outcome], { ...deps, now: t0 + at });
      }
      expect(fs.readFileSync(kind === "directory" ? path.join(file, "inner") : file, "utf-8")).toBe(kind === "directory" ? "kept\n" : "edited\n");
      expect(sh(root, "rev-parse", "HEAD")).toBe(head);
      expect(sh(root, "for-each-ref", SET_ASIDE_REF_PREFIX)).toBe("");
      expect(sends).toEqual([]);
      const findings = posts.filter(([p]) => p === "/cli/signal/add");
      expect(findings).toHaveLength(1);
      expect(findings[0][1].title).toContain("still holds the checkout behind origin/main");
    }
  });

  test("a save whose level never said how it ended is sorted out by the disk: only the files replaced are told of, and a save nothing used is dropped", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "b.ts"), "mine\n");
    fs.writeFileSync(path.join(root, "a.ts"), "mine\n");
    const { ref } = await saveAside(root, ["a.ts", "b.ts"]);
    const sent: string[] = [];
    const deps = { sendBrief: async (_to: string, body: string) => { sent.push(body); return "sent" as const; }, finding: async () => {}, upstream: "origin/main", host: "laptop", now: Date.now() };
    const aside = { ref, files: ["a.ts", "b.ts"], at: Date.now(), conversation: "conv_x", transcript: null, pending: true as const };
    fs.writeFileSync(path.join(root, "a.ts"), "main's\n");
    expect(await tellResumed(root, [aside], deps)).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("  a.ts");
    expect(sent[0]).not.toContain("  b.ts");
    fs.writeFileSync(path.join(root, "a.ts"), "mine\n");
    expect(await tellResumed(root, [aside], deps)).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(sh(root, "for-each-ref", SET_ASIDE_REF_PREFIX)).toBe("");
  });

  test("who settles a held file: its writer while around, nobody once it finished or no session wrote it, and never one inside its grace or a turn", () => {
    const now = 100 * HOUR;
    const s = (id: string, idle: number, status: string | null = null) => session(id, { lastActivity: now - idle, status });
    const owners = new Map([["done", s("d", 2 * HOUR)], ["typing", s("d", 2 * HOUR)], ["fresh", s("d", 2 * HOUR)], ["here", s("h", MIN)], ["left", s("h", MIN)], ["turn", s("t", 2 * HOUR, "working")], ["unasked", s("h", MIN)], ["justasked", s("h", MIN)], ["askedgone", s("d", 2 * HOUR)], ["hadhour", s("d", 2 * HOUR)]]);
    const asked: Record<string, number> = { here: 3 * HOUR, left: 3 * HOUR, turn: 3 * HOUR, justasked: 40 * MIN, askedgone: 40 * MIN, hadhour: HOUR };
    const held: Record<string, number> = { fresh: 10 * MIN };
    const quiet: Record<string, number> = { typing: MIN, here: 5 * MIN };
    const by = settleBy(["done", "typing", "fresh", "nobody", "here", "left", "turn", "unasked", "justasked", "askedgone", "hadhour"], { owners }, { now, heldFor: (f) => held[f] ?? 3 * HOUR, quietFor: (f) => quiet[f] ?? 3 * HOUR, askedFor: (f) => asked[f] ?? null });
    expect(by).toEqual({ ask: ["here", "left", "turn", "unasked", "justasked"], aside: ["done", "nobody", "left", "hadhour"] });
  });

  test("past the grace, each writer gets one machine-wake brief about its own files with their merge files; a failed send is asked again with the same client id", async () => {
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

    // Past it: A and B are each sent one brief (B's fails); c.ts waits for them, since a level is all or nothing; only who heard is told.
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
    expect(lastReport().level.told).toEqual([expect.objectContaining({ to: "session", conversation_id: "conv_a", files: 1 })]);

    // The id the pipeline page's ask uses too, so a writer told there is not told again here.
    const since = lastReport().level.since;
    expect(toA.clientId).toBe(levelAskClientId({ device_id: "dev-6", path: root, files: ["a.ts", "b.ts", "c.ts"], mine: ["a.ts"], since, conversation: "conv_a" }));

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
    expect(posts.some(([p]) => p === "/cli/signal/add")).toBe(false);
    const told = lastReport().level.told;
    expect(told.map((t: CheckoutTold) => (t.to === "session" ? t.conversation_id : "finding")).sort()).toEqual(["conv_a", "conv_b"]);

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
    for (at of [0, 1, 2, 3, 6, 7, 14, 15, 30, 31, 40]) {
      // The writer stays around, so it is asked throughout rather than its edit set aside.
      fs.utimesSync(transcript, start / 1000 + at * 60, start / 1000 + at * 60);
      await reportCheckouts([outcome], { ...deps, now: start + at * MIN });
    }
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
