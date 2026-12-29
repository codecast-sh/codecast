// A deploy step gives up on a machine with no room to make its tree within minutes (makingWithin), where it once sat
// out its whole 90-minute Send queued for a materialize place on a Mac short of memory (dp-5756, dp-5768, dp-5774 on
// Dec 15). Anything else that makes a tree still waits its turn.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireFileSlot, listFileSlots } from "../lockFile.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { machineSlotDir } from "../machineSlot.js";
import { machineMemoryProbe } from "../watcherMemory.js";
import { stepCheckout } from "../deployAtCommit.js";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir.js";
import { makingFirst, makingWithin, materializing, NoRoomToMake } from "./materializeSlot.js";
import { acquiredTree } from "../workflow/mergeScratch.js";

isolateCodecastDirEachTest("cast-materialize-");

const read = machineMemoryProbe.read;
// The kernel's own pressure level: the machine is short of memory, so the slot holds one maker at a time.
const shortOfMemory = () => { machineMemoryProbe.read = () => ({ pressureLevel: 2, availableBytes: 0, swapTotalBytes: 0, swapUsedBytes: 0 } as any); };
let held: (() => void) | null = null;
const slots = () => listFileSlots(machineSlotDir("materialize"));
const queued = (n: number) => pollUntil(() => slots().waiting.length === n, `${n} waiting to make`, { ms: 20_000 });
/** Another process making a tree holds the one place memory leaves. */
const someoneMaking = async () => { held = await acquireFileSlot(machineSlotDir("materialize"), 1, { what: "worktree someone-else" }); };
afterEach(() => { held?.(); held = null; machineMemoryProbe.read = read; });

describe("making a tree on a machine short of memory", () => {
  test("inside makingWithin it gives up once the wait runs out, naming the device's lack, and makes nothing", async () => {
    shortOfMemory();
    await someoneMaking();
    let made = false;
    const started = Date.now();
    const err = await makingWithin(1_500, () => materializing("worktree t", async () => { made = true; })).catch((e) => e);
    expect(err).toBeInstanceOf(NoRoomToMake);
    expect(err.message).toBe("device short of memory: could not make worktree t in time (the machine stayed short of memory)");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(made).toBe(false);
  }, 30_000);

  test("a deploy waiting inside makingWithin goes ahead of a maker that queued before it", async () => {
    shortOfMemory();
    await someoneMaking();
    const order: string[] = [];
    const changeRun = materializing("worktree change-run", async () => { order.push("change run"); });
    await queued(1);
    const deploy = makingWithin(10_000, () => materializing("worktree deploy-cli", async () => { order.push("deploy"); }));
    await queued(2);
    held!();
    held = null;
    await Promise.all([changeRun, deploy]);
    expect(order).toEqual(["deploy", "change run"]);
  }, 30_000);

  test("outside it a making waits its turn however long, and goes once the place frees", async () => {
    shortOfMemory();
    await someoneMaking();
    let made = false;
    const making = materializing("worktree t", async () => { made = true; });
    await Bun.sleep(2_500);
    expect(made).toBe(false);
    held!();
    held = null;
    await making;
    expect(made).toBe(true);
  }, 30_000);
});

describe("making a deploy's tree while change runs hold every place", () => {
  // dp-7593 (Dec 20): two change runs held both materialize places on an offload box with memory to spare, and the cli
  // deploy's Send gave up after its three minutes: "device busy: could not make worktree deploy-cli in time".
  const plenty = () => { machineMemoryProbe.read = () => null; };
  const holders: Array<() => void> = [];
  const changeRunMaking = async () => { holders.push(await acquireFileSlot(machineSlotDir("materialize"), 2, { what: "worktree change-run" })); };
  afterEach(() => { while (holders.length) holders.pop()!(); });

  test("a deploy takes the place set aside for deploys at once", async () => {
    plenty();
    await changeRunMaking();
    await changeRunMaking();
    let made = false;
    await makingWithin(1_500, () => materializing("worktree deploy-cli", async () => { made = true; }));
    expect(made).toBe(true);
  }, 30_000);

  // 2026-12-29: a landing holding the repository's lease waited over 28 minutes behind other sessions' worktrees.
  test("a landing's tree takes that place too, checkout and setup both, while change runs hold the rest and queue for more", async () => {
    plenty();
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "landing-tree-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t.t", ...args], { encoding: "utf-8" }).trim();
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "base");
    await changeRunMaking();
    await changeRunMaking();
    let queuedRan = false;
    const changeRun = materializing("worktree change-run-3", async () => { queuedRan = true; });
    await queued(1);
    const tree = await acquiredTree(repo, git("rev-parse", "HEAD"));
    await tree.setup();
    expect(fs.existsSync(tree.path)).toBe(true);
    expect(queuedRan).toBe(false);
    await tree.release();
    holders.pop()!();
    await changeRun;
    fs.rmSync(repo, { recursive: true, force: true });
  }, 60_000);

  test("a landing waits for its place however long, never failing for want of one", async () => {
    shortOfMemory();
    await someoneMaking();
    let made = false;
    const landing = makingFirst(() => materializing("worktree merge-scratch", async () => { made = true; }));
    await Bun.sleep(2_500);
    expect(made).toBe(false);
    held!();
    held = null;
    await landing;
    expect(made).toBe(true);
  }, 30_000);

  test("a change run queued for a place does not stand ahead of the deploy", async () => {
    plenty();
    await changeRunMaking();
    await changeRunMaking();
    let queuedMade = false;
    const changeRun = materializing("worktree change-run-3", async () => { queuedMade = true; });
    await queued(1);
    let made = false;
    await makingWithin(2_500, () => materializing("worktree deploy-cli", async () => { made = true; }));
    expect(made).toBe(true);
    expect(queuedMade).toBe(false);
    holders.pop()!();
    await changeRun;
    expect(queuedMade).toBe(true);
  }, 30_000);

  test("anything else still waits for one of the two places while a deploy holds the third", async () => {
    plenty();
    await changeRunMaking();
    await changeRunMaking();
    let release!: () => void;
    const deployHolds = new Promise<void>((r) => { release = r; });
    const deploy = makingWithin(1_500, () => materializing("worktree deploy-cli", () => deployHolds));
    await pollUntil(() => slots().holding.length === 3, "the deploy to take the third place", { ms: 20_000 });
    let made = false;
    const other = materializing("worktree change-run-3", async () => { made = true; });
    await Bun.sleep(2_000);
    expect(made).toBe(false);
    release();
    await deploy;
    await Bun.sleep(1_500);
    expect(made).toBe(false);
    holders.pop()!();
    await other;
    expect(made).toBe(true);
  }, 30_000);
});

describe("a deploy step's tree", () => {
  const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: os.tmpdir() };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: ENV, encoding: "utf8" }).trim();
  let dir = "", checkout = "", old = "", landed = "";
  beforeAll(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-deploy-room-")));
    checkout = path.join(dir, "checkout");
    fs.mkdirSync(checkout);
    git(checkout, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(checkout, "send.sh"), "echo old\n");
    git(checkout, "add", "-A");
    git(checkout, "commit", "-qm", "base");
    old = git(checkout, "rev-parse", "HEAD");
    // main moves on elsewhere; the checkout fetches it and stays behind, as the Main Mac's did (bf27133).
    const other = path.join(dir, "other");
    git(dir, "clone", "-q", checkout, other);
    git(checkout, "remote", "add", "origin", other);
    fs.writeFileSync(path.join(other, "send.sh"), "echo new\n");
    git(other, "commit", "-qam", "new send");
    landed = git(other, "rev-parse", "HEAD");
    git(checkout, "fetch", "-q", "origin");
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("on a machine with no room it fails within its wait, once, with the device's lack leading its error", async () => {
    shortOfMemory();
    await someoneMaking();
    let tries = 0;
    // The tree as keptTree makes it the first time: through the materialize slot.
    const tree = () => { tries++; return materializing("worktree merge-scratch-t", async () => { throw new Error("made a tree"); }); };
    const started = Date.now();
    const at = await stepCheckout(checkout, landed, "sh send.sh $sha", { target: "cli", tree, wait: () => {}, makeWaitMs: 1_500 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(tries).toBe(1);
    expect(at).toEqual({ error: `device short of memory: could not make worktree merge-scratch-t in time (the machine stayed short of memory). This checkout (at ${old.slice(0, 7)}) is behind ${landed.slice(0, 7)}.` });
  }, 30_000);
});
