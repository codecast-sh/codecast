import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LiveSyncJobs, MIRROR_ACTIVE_WINDOW_MS, MIRROR_ACTIVITY_POLL_MS, MIRROR_LAPTOP_CHECK_MS, MIRROR_RESERVATION_MS, type MirrorActivity, type MirrorReport } from "./liveSyncJobs";
import { writeHosts, type CloudHost } from "../browser/cloudHost";
import type { HostSide } from "./liveSync";
import { pollUntil } from "../test-helpers/pollUntil";
import { snapshotSlots } from "../wipSnapshot";
import { runSide, type LandResult, type SnapshotResult } from "./syncSide";

setDefaultTimeout(90_000);

let dir: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();
const read = (p: string) => fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-jobs-")));
  fs.mkdirSync(path.join(dir, "laptop"));
  git(path.join(dir, "laptop"), "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(dir, "laptop/a.txt"), "a\n");
  git(path.join(dir, "laptop"), "add", "-A");
  git(path.join(dir, "laptop"), "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base");
  execFileSync("git", ["clone", "-q", path.join(dir, "laptop"), path.join(dir, "host")]);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function harness(extra: Partial<ConstructorParameters<typeof LiveSyncJobs>[0]> = {}) {
  const reports: MirrorReport[] = [];
  let clock = 1_000_000;
  let hostCalls = 0;
  const activity: MirrorActivity = { conversation_id: "conv1", message_count: 5, status: "active", owner_device_id: "host-dev", host_online: true };
  const host = path.join(dir, "host");
  const hooks: { beforeSnapshot?: () => Promise<void>; land?: () => Promise<LandResult> } = {};
  const jobs = new LiveSyncJobs({
    report: async (_id, r) => { reports.push(r); },
    activity: async () => [{ ...activity }],
    hostFor: () => ({ address: "h", user: "u", keyPath: "k", remoteBaseDir: "/w" } as any),
    log: () => {},
    jobsFile: path.join(dir, "jobs.json"),
    now: () => clock,
    hostSide: (_spec, _h, local, scope): HostSide => ({
      snapshot: async () => { hostCalls++; await hooks.beforeSnapshot?.(); return runSide<SnapshotResult>({ op: "snapshot", cwd: host, scope, commit: true, ref: "refs/codecast/sync/conv1", held: true }); },
      land: (sha, expectTree) => { hostCalls++; return hooks.land ? hooks.land() : runSide<LandResult>({ op: "land", cwd: host, scope, sha, expectTree, held: true }); },
      fetch: async () => { git(local, "fetch", "-q", host, "+refs/codecast/sync/conv1:refs/codecast/sync/conv1"); },
      send: async (sha) => { git(local, "push", "-q", "--force", host, `${sha}:refs/codecast/sync/conv1-laptop`); },
    }),
    ...extra,
  });
  return { jobs, reports, activity, host, hooks, advance: (ms: number) => { clock += ms; }, hostCalls: () => hostCalls };
}
const spec = () => ({ conversation_id: "conv1", host_device_id: "host-dev", remote_cwd: "/w/r", local_root: path.join(dir, "laptop") });
const mirrorDir = () => path.join(dir, "laptop/.codecast/worktrees/sync-conv1");

test("syncs both ways while the session works, pauses without touching the host when it idles, resumes when it works again", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  fs.writeFileSync(path.join(h.host, "a.txt"), "host edit\n");
  await h.jobs.pass();
  expect(read(path.join(mirrorDir(), "a.txt"))).toBe("host edit\n");
  expect(h.reports.map((r) => r.status)).toEqual(["starting", "live"]);
  expect(h.reports[1]).toMatchObject({ path: mirrorDir(), mode: "two_way" });

  fs.writeFileSync(path.join(mirrorDir(), "b.txt"), "from the laptop\n");
  h.advance(5_000); await h.jobs.pass();
  expect(read(path.join(h.host, "b.txt"))).toBe("from the laptop\n");
  expect(h.reports.at(-1)).toMatchObject({ status: "live", to_host: 1, to_laptop: 0 });

  h.advance(MIRROR_ACTIVE_WINDOW_MS + MIRROR_ACTIVITY_POLL_MS);
  await h.jobs.pass();
  expect(h.reports.at(-1)!.status).toBe("paused");
  const calls = h.hostCalls();
  h.advance(MIRROR_LAPTOP_CHECK_MS); await h.jobs.pass();
  expect(h.hostCalls()).toBe(calls);

  h.activity.message_count = 9;
  h.advance(MIRROR_ACTIVITY_POLL_MS);
  fs.writeFileSync(path.join(h.host, "c.txt"), "new\n");
  await h.jobs.pass();
  expect(read(path.join(mirrorDir(), "c.txt"))).toBe("new\n");
  expect(h.reports.at(-1)).toMatchObject({ status: "live", to_laptop: 1 });
  await h.jobs.stop("conv1");
});

test("a laptop edit made while the session idles reaches an awake host, and never wakes a sleeping one", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  await h.jobs.pass();
  h.advance(MIRROR_ACTIVE_WINDOW_MS + MIRROR_ACTIVITY_POLL_MS);
  h.activity.host_online = false;
  await h.jobs.pass();
  fs.writeFileSync(path.join(mirrorDir(), "idle.txt"), "typed while idle\n");
  const calls = h.hostCalls();
  h.advance(MIRROR_ACTIVITY_POLL_MS); await h.jobs.pass();
  expect(h.hostCalls()).toBe(calls);
  expect(read(path.join(h.host, "idle.txt"))).toBeNull();

  h.activity.host_online = true;
  h.advance(MIRROR_ACTIVITY_POLL_MS); await h.jobs.pass();
  expect(read(path.join(h.host, "idle.txt"))).toBe("typed while idle\n");
  await h.jobs.stop("conv1");
});

test("a conflict is reported with its files, and a pick from the web settles it", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  await h.jobs.pass();
  fs.writeFileSync(path.join(mirrorDir(), "a.txt"), "laptop\n");
  fs.writeFileSync(path.join(h.host, "a.txt"), "host\n");
  h.advance(5_000); await h.jobs.pass();
  expect(h.reports.at(-1)).toMatchObject({ status: "conflict", conflicts: ["a.txt"] });
  await h.jobs.handleCommand({ ...spec(), enable: true, resolve: { keep: "cloud" } });
  expect(read(path.join(mirrorDir(), "a.txt"))).toBe("host\n");
  h.advance(5_000); await h.jobs.pass();
  expect(h.reports.at(-1)).toMatchObject({ status: "live", conflicts: [] });
  await h.jobs.stop("conv1");
});

test("a pick that never lands, because the host's files keep changing under it, is an error and the conflict stays", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  await h.jobs.pass();
  fs.writeFileSync(path.join(mirrorDir(), "a.txt"), "laptop\n");
  fs.writeFileSync(path.join(h.host, "a.txt"), "host\n");
  h.advance(5_000); await h.jobs.pass();
  expect(h.reports.at(-1)).toMatchObject({ status: "conflict", conflicts: ["a.txt"] });
  let lands = 0;
  h.hooks.land = async () => { lands++; return { landed: false, reason: "moved", tree: "" }; };
  await expect(h.jobs.handleCommand({ ...spec(), enable: true, resolve: { keep: "laptop" } })).rejects.toThrow(/kept changing/);
  expect(lands).toBe(3);
  expect(h.jobs.describe("conv1")!.conflicts).toEqual(["a.txt"]);
  h.hooks.land = undefined;
  await h.jobs.stop("conv1");
});

test("a tick still in flight when the sync stops reports nothing after off", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  fs.writeFileSync(path.join(h.host, "a.txt"), "host edit\n");
  let release!: () => void;
  let reached!: () => void;
  const atSnapshot = new Promise<void>((r) => { reached = r; });
  h.hooks.beforeSnapshot = () => { reached(); return new Promise<void>((r) => { release = r; }); };
  const pass = h.jobs.pass();
  await atSnapshot;
  await h.jobs.stop("conv1");
  h.hooks.beforeSnapshot = undefined;
  release();
  await pass;
  expect(h.reports.map((r) => r.status)).toEqual(["starting", "off"]);
});

test("watch only: an edit in the laptop copy stops it; overwrite keeps that edit under a backup ref and lands the host's", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true, mode: "from_cloud" });
  await h.jobs.pass();
  fs.writeFileSync(path.join(mirrorDir(), "a.txt"), "my laptop edit\n");
  fs.writeFileSync(path.join(h.host, "a.txt"), "host moved on\n");
  h.advance(5_000); await h.jobs.pass();
  expect(h.reports.at(-1)).toMatchObject({ status: "local_edit", files: ["a.txt"], mode: "from_cloud" });
  await h.jobs.handleCommand({ ...spec(), enable: true, overwrite: true });
  h.advance(5_000); await h.jobs.pass();
  expect(read(path.join(mirrorDir(), "a.txt"))).toBe("host moved on\n");
  const backup = git(mirrorDir(), "for-each-ref", "--format=%(refname)", "refs/codecast/backup/").split("\n")[0]!;
  expect(git(mirrorDir(), "show", `${backup}:a.txt`)).toBe("my laptop edit");
  await h.jobs.stop("conv1");
});

// Turn snapshots of other checkouts share the daemon's slots; the web calls the laptop offline when this takes too long.
test("a person's overwrite waits for no snapshot slot, for tracked or untracked edits", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true, mode: "from_cloud" });
  await h.jobs.pass();
  fs.writeFileSync(path.join(mirrorDir(), "a.txt"), "my laptop edit\n");
  fs.writeFileSync(path.join(mirrorDir(), "new.txt"), "my new file\n");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const held = [snapshotSlots.run(() => gate), snapshotSlots.run(() => gate)];
  let done = false;
  const overwrite = h.jobs.handleCommand({ ...spec(), enable: true, overwrite: true }).finally(() => { done = true; });
  try {
    await pollUntil(() => done || snapshotSlots.waiting() > 0, "the overwrite to finish or queue", { ms: 20_000 });
    expect({ done, waiting: snapshotSlots.waiting() }).toEqual({ done: true, waiting: 0 });
  } finally {
    release();
    await Promise.all([...held, overwrite]);
  }
  const backup = git(mirrorDir(), "for-each-ref", "--format=%(refname)", "refs/codecast/backup/").split("\n")[0]!;
  expect(git(mirrorDir(), "show", `${backup}:a.txt`)).toBe("my laptop edit");
  expect(git(mirrorDir(), "show", `${backup}:new.txt`)).toBe("my new file");
  await h.jobs.stop("conv1");
});

test("switching watch-only to two-way sends the edit that stopped it", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true, mode: "from_cloud" });
  await h.jobs.pass();
  fs.writeFileSync(path.join(mirrorDir(), "a.txt"), "keep me\n");
  h.advance(5_000); await h.jobs.pass();
  expect(h.reports.at(-1)!.status).toBe("local_edit");
  await h.jobs.handleCommand({ ...spec(), enable: true, mode: "two_way" });
  h.advance(5_000); await h.jobs.pass();
  expect(read(path.join(h.host, "a.txt"))).toBe("keep me\n");
  await h.jobs.stop("conv1");
});

test("a session that leaves the host ends its sync; jobs and their agreed state survive a restart", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  await h.jobs.pass();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "jobs.json"), "utf-8"));
  expect(saved[0].spec).toEqual({ ...spec(), mode: "two_way" });
  expect(saved[0].state.base).toMatch(/^[0-9a-f]{40}$/);

  // Restarted: an edit made here while the daemon was down travels, and is not overwritten by the host's tree.
  fs.writeFileSync(path.join(mirrorDir(), "down.txt"), "made while stopped\n");
  const again = harness();
  await again.jobs.resumeAll();
  await again.jobs.pass();
  expect(read(path.join(again.host, "down.txt"))).toBe("made while stopped\n");

  again.activity.owner_device_id = "my-laptop";
  again.advance(MIRROR_ACTIVITY_POLL_MS); await again.jobs.pass();
  expect(again.reports.at(-1)).toEqual({ status: "off" });
  expect(JSON.parse(fs.readFileSync(path.join(dir, "jobs.json"), "utf-8"))).toEqual([]);
});

test("a session that finished keeps its sync", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  await h.jobs.pass();
  h.activity.status = "completed";
  h.advance(MIRROR_ACTIVITY_POLL_MS); await h.jobs.pass();
  expect(h.reports.at(-1)!.status).not.toBe("off");
  expect(JSON.parse(fs.readFileSync(path.join(dir, "jobs.json"), "utf-8"))).toHaveLength(1);
  await h.jobs.stop("conv1");
});

test("an older daemon's job file, specs only, still resumes", async () => {
  fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify([spec()]));
  const h = harness();
  await h.jobs.resumeAll();
  await h.jobs.pass();
  expect(h.reports.map((r) => r.status)).toEqual(["starting", "live"]);
  await h.jobs.stop("conv1");
});

test("a tailnet dial that fails is retried at once on the next address, and shows no error", async () => {
  const failed: string[] = [];
  const h = harness({ hostFailed: (id) => { failed.push(id); return failed.length === 1; } });
  await h.jobs.handleCommand({ ...spec(), enable: true });
  let dials = 0;
  h.hooks.beforeSnapshot = async () => { if (++dials === 1) throw new Error("on the host: ssh: connect to host 100.101.102.103 port 22: Operation timed out"); };
  await h.jobs.pass();
  expect(failed).toEqual(["host-dev"]);
  expect(dials).toBe(2);
  expect(h.reports.some((r) => r.status === "error")).toBe(false);
  await h.jobs.stop("conv1");
});

test("a failure the daemon cannot route around shows the error and backs off", async () => {
  const failed: string[] = [];
  const h = harness({ hostFailed: (id) => { failed.push(id); return false; } });
  await h.jobs.handleCommand({ ...spec(), enable: true });
  h.hooks.beforeSnapshot = async () => { throw new Error("on the host: fatal: not a git repository"); };
  await h.jobs.pass();
  expect(failed).toEqual(["host-dev"]);
  expect(h.reports.at(-1)).toMatchObject({ status: "error" });
  await h.jobs.stop("conv1");
});

test("a file left out by name is named in the log once and again when it changes, never with what it holds; the laptop copy gets its own", async () => {
  const lines: string[] = [];
  const h = harness({ log: (l) => { lines.push(l); } });
  fs.writeFileSync(path.join(dir, "laptop/.env"), "laptop-value\n");
  fs.writeFileSync(path.join(h.host, "app.env"), "host-value\n");
  await h.jobs.handleCommand({ ...spec(), enable: true });
  await h.jobs.pass();
  expect(read(path.join(mirrorDir(), ".env"))).toBe("laptop-value\n");
  expect(read(path.join(mirrorDir(), "app.env"))).toBeNull();
  h.advance(5_000); await h.jobs.pass();
  h.advance(5_000); await h.jobs.pass();
  const about = (f: string) => lines.filter((l) => l.includes(`: ${f} stays on the `));
  expect(about("app.env")).toHaveLength(1);
  expect(about("app.env")[0]).toMatch(/cloud side.*sync_always/);
  expect(about(".env")).toHaveLength(1);
  fs.writeFileSync(path.join(h.host, "app.env"), "another host-value\n");
  h.advance(5_000); await h.jobs.pass();
  expect(about("app.env")).toHaveLength(2);
  expect(lines.join("\n")).not.toContain("value");
  expect(h.reports.flatMap((r) => r.skipped ?? []).some((s) => s.path === "app.env" && s.side === "cloud")).toBe(true);
  await h.jobs.stop("conv1");
});

for (const mode of ["two_way", "from_cloud"] as const) {
  test(`setup does not invent an explicitly synced file absent on the cloud, ${mode}`, async () => {
    const h = harness({ scopeFor: () => ({ always: [".env.local"] }) });
    fs.writeFileSync(path.join(dir, "laptop/.env.local"), "synthetic-neighbor-value\n");
    await h.jobs.handleCommand({ ...spec(), mode, enable: true });
    await h.jobs.pass();
    expect(read(path.join(mirrorDir(), ".env.local"))).toBeNull();
    h.advance(5_000); await h.jobs.pass();
    expect(h.reports.at(-1)?.status).toBe("live");
    expect(read(path.join(h.host, ".env.local"))).toBeNull();
    await h.jobs.stop("conv1");
  });
}

test("a saved job whose laptop copy is gone starts from the session's folder, and writes nothing over it", async () => {
  const h = harness();
  await h.jobs.handleCommand({ ...spec(), enable: true });
  fs.writeFileSync(path.join(h.host, "a.txt"), "the session's work\n");
  await h.jobs.pass();
  const before = git(h.host, "status", "--porcelain");
  git(path.join(dir, "laptop"), "worktree", "remove", "--force", mirrorDir());

  const again = harness();
  await again.jobs.resumeAll();
  const saved = JSON.parse(fs.readFileSync(path.join(dir, "jobs.json"), "utf-8"))[0].state;
  await again.jobs.pass();
  expect(read(path.join(again.host, "a.txt"))).toBe("the session's work\n");
  expect(git(again.host, "status", "--porcelain")).toBe(before);
  expect(read(path.join(mirrorDir(), "a.txt"))).toBe("the session's work\n");
  expect(again.reports.at(-1)).toMatchObject({ status: "live", to_host: 0 });
  expect(saved).toEqual({}); // forgotten on disk too, before the first tick
  await again.jobs.stop("conv1");
});

describe("a machine kept for its records", () => {
  let saved: string | undefined;
  const register = (more: Partial<CloudHost>) => writeHosts([{ id: "i-1", provider: "aws", region: "us-west-2", user: "ubuntu", keyPath: "/k", platform: "linux", address: "198.51.100.1", deviceId: "host-dev", ...more }]);
  const RECORDS = { reservedFor: "records, until further notice", reservationReadAt: 1 }, ORDINARY = { reservationReadAt: 1 };
  const offline = async (): Promise<never> => { throw new Error("offline"); };
  const jobsFile = () => JSON.parse(fs.readFileSync(path.join(dir, "jobs.json"), "utf-8"));
  beforeEach(() => { saved = process.env.CODECAST_DIR; process.env.CODECAST_DIR = path.join(dir, "codecast"); });
  afterEach(() => { if (saved === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = saved; });

  for (const [what, entry, why] of [["with a records reservation", RECORDS, "records, until further notice"], ["whose reservation was never read", {}, "could not be read yet"]] as const) {
    test(`${what}: no sync starts, in either mode, and nothing is dialed or made`, async () => {
      register(entry);
      const h = harness({ reservations: offline });
      for (const mode of ["two_way", "from_cloud"] as const) await expect(h.jobs.handleCommand({ ...spec(), mode, enable: true })).rejects.toThrow(why);
      await h.jobs.pass();
      expect(h.hostCalls()).toBe(0);
      expect(fs.existsSync(mirrorDir())).toBe(false);
      expect(fs.existsSync(path.join(dir, "jobs.json"))).toBe(false);
    });

    test(`${what}: a saved sync is held with its reason, and goes on once the machine is open`, async () => {
      register(ORDINARY);
      const h = harness({ reservations: offline });
      await h.jobs.handleCommand({ ...spec(), enable: true });
      await h.jobs.pass();
      const kept = jobsFile();
      fs.writeFileSync(path.join(mirrorDir(), "laptop.txt"), "made here\n");

      register(entry);
      const again = harness({ reservations: offline });
      await again.jobs.resumeAll();
      for (let i = 0; i < 3; i++) { again.advance(MIRROR_ACTIVE_WINDOW_MS); await again.jobs.pass(); }
      await expect(again.jobs.syncNow("conv1")).rejects.toThrow(why);
      expect(again.hostCalls()).toBe(0);
      expect(jobsFile()).toEqual(kept);
      expect(again.reports).toHaveLength(1);
      expect(again.reports[0]).toMatchObject({ status: "error", error: expect.stringContaining(why) });

      register(ORDINARY);
      again.advance(MIRROR_ACTIVE_WINDOW_MS); await again.jobs.pass();
      expect(read(path.join(again.host, "laptop.txt"))).toBe("made here\n");
      expect(again.reports.at(-1)).toMatchObject({ status: "live", to_host: 1 });
      await again.jobs.stop("conv1");
    });
  }

  test("a reservation that comes while a sync runs stops the next tick, as the server says it", async () => {
    register(ORDINARY);
    let label: string | undefined;
    const h = harness({ reservations: async () => [{ device_id: "host-dev", reserved_for: label }] });
    await h.jobs.handleCommand({ ...spec(), enable: true });
    await h.jobs.pass();
    const calls = h.hostCalls();
    label = "records: kept";
    fs.writeFileSync(path.join(mirrorDir(), "late.txt"), "late\n");
    h.advance(MIRROR_RESERVATION_MS); await h.jobs.pass();
    h.advance(MIRROR_RESERVATION_MS); await h.jobs.pass();
    expect(h.hostCalls()).toBe(calls);
    expect(read(path.join(h.host, "late.txt"))).toBeNull();
    expect(h.reports.at(-1)).toMatchObject({ status: "error", error: expect.stringContaining("records: kept") });
    expect(jobsFile()).toHaveLength(1);
    await h.jobs.stop("conv1");
  });

  test("the server's word holds the sync also when the registry cannot take it down", async () => {
    register(ORDINARY);
    const h = harness({ reservations: async () => [{ device_id: "host-dev", reserved_for: "records: kept" }] });
    fs.writeFileSync(path.join(dir, "jobs.json"), JSON.stringify([{ spec: spec(), state: {} }]));
    fs.writeFileSync(path.join(dir, "codecast/browser/hosts.json.lock"), "held");
    await h.jobs.resumeAll();
    h.advance(5_000); await h.jobs.pass();
    await expect(h.jobs.syncNow("conv1")).rejects.toThrow("records: kept");
    expect(h.hostCalls()).toBe(0);
    await h.jobs.stop("conv1");
  });
});
