import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  awaitRun,
  follow,
  ignoredPathsIn,
  localTransport,
  matchJob,
  pickHost,
  planRun,
  readRecord,
  runnerCommand,
  runnerProgram,
  submitRun,
  type Out,
  type Transport,
} from "./client.js";
import { parseRunArgs, parseVerbArgs, registeredHostId, shieldCommandArgv } from "./cli.js";
import type { HostInfoWire, RunStateWire } from "./hostRunner.js";
import { hardwareId } from "../machineKey.js";
import { pollUntil } from "../test-helpers/pollUntil.js";

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

let root: string;
let laptop: string;
let host: string;
let t: Transport;

function capture(): Out & { stdout: () => string; stderr: () => string } {
  let out = "";
  let err = "";
  return { out: (b) => { out += b.toString(); }, err: (b) => { err += b.toString(); }, stdout: () => out, stderr: () => err };
}

const runnerJson = <T>(args: string[], input?: string): T => {
  const r = input === undefined ? t.run(runnerCommand(args), { input: runnerProgram().text, timeoutMs: 30_000 }) : t.run(runnerCommand(args, { install: false }), { input, timeoutMs: 30_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout.toString().trim().split("\n").pop()!) as T;
};

/** What the host last read of its own reservation: a label, null for none, or "unread". */
const hostReservation = (label: string | null | "unread") => {
  const dir = path.join(host, ".codecast");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".device_binding.json"), JSON.stringify({ hw: hardwareId() || "none", id: "stand-in" }));
  if (label === "unread") fs.rmSync(path.join(dir, "own-reservation.json"), { force: true });
  else fs.writeFileSync(path.join(dir, "own-reservation.json"), JSON.stringify({ device_id: "stand-in", reserved_for: label, read_at: 1 }));
};

async function start(argv: string[], env: Record<string, string> = {}, reservedWhy?: string) {
  const plan = planRun(laptop, argv);
  const rec = await submitRun({ plan, transport: t, host: { id: "local", address: "localhost", user: "", keyPath: "", local: host }, hostRepo: path.join(host, "src", "demo"), env, ...(reservedWhy ? { reservedWhy } : {}), quiet: true, io: capture() });
  return rec;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cast-run-"));
  laptop = path.join(root, "laptop");
  host = path.join(root, "host");
  fs.mkdirSync(laptop, { recursive: true });
  fs.mkdirSync(path.join(host, "src"), { recursive: true });
  process.env.CAST_RUN_LOCAL_DIR = path.join(root, "records");
  git(laptop, "init", "-q", ".");
  git(laptop, "config", "user.email", "t@t");
  git(laptop, "config", "user.name", "t");
  fs.writeFileSync(path.join(laptop, "bun.lock"), "lock v1\n");
  fs.mkdirSync(path.join(laptop, ".codecast"));
  fs.writeFileSync(path.join(laptop, ".codecast", "workspace.toml"), `[setup]
install = ["mkdir -p node_modules/dep && echo installed > node_modules/dep/marker"]

[run]
deps_key = ["bun.lock"]

[[run.jobs]]
name = "gen"
argv = ["bash", "gen.sh"]
outputs = ["out/**", "gen.txt"]
`);
  fs.writeFileSync(path.join(laptop, "gen.sh"), 'cat src.txt; echo err-line >&2; cat node_modules/dep/marker; mkdir -p out; echo artifact > out/a.txt; sleep "${SLEEP:-0}"; echo from-host > gen.txt; exit "${CODE:-0}"\n');
  fs.writeFileSync(path.join(laptop, "src.txt"), "committed\n");
  fs.writeFileSync(path.join(laptop, "gen.txt"), "original\n");
  fs.writeFileSync(path.join(laptop, ".gitignore"), "out/\nnode_modules/\n.env\n");
  git(laptop, "add", "-A");
  git(laptop, "commit", "-qm", "init");
  git(root, "clone", "-q", laptop, path.join(host, "src", "demo"));
  t = localTransport(host);
  hostReservation(null);
});

afterAll(() => {
  delete process.env.CAST_RUN_LOCAL_DIR;
  // Where sudo needs no password (CI), slots get the golden's node_modules as
  // overlayfs mounts, and their root-owned work dirs refuse an rm until the
  // mounts are gone; a hardlinked golden is sealed read-only. Release both.
  if (process.platform === "linux") {
    const mounts = fs.readFileSync("/proc/self/mounts", "utf-8").split("\n").map((l) => l.split(" ")[1]).filter((m) => m?.startsWith(root));
    for (const m of mounts.reverse()) spawnSync("sudo", ["-n", "umount", "-l", m]);
    spawnSync("sudo", ["-n", "rm", "-rf", root]);
  }
  spawnSync("chmod", ["-R", "u+w", root]);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("cast run over a local stand-in host", () => {
  test("uncommitted work travels, both streams come back, outputs land, the command's code is the exit code", async () => {
    fs.writeFileSync(path.join(laptop, "src.txt"), "uncommitted\n");
    const rec = await start(["bash", "gen.sh"], { CODE: "3" }, "part of the job the host is kept for");
    const io = capture();
    const code = await awaitRun(t, rec, io, { quiet: true });
    expect(code).toBe(3);
    expect(io.stdout()).toBe("uncommitted\ninstalled\n");
    expect(io.stderr()).toBe("err-line\n");
    expect(fs.readFileSync(path.join(laptop, "out", "a.txt"), "utf-8")).toBe("artifact\n");
    expect(fs.readFileSync(path.join(laptop, "gen.txt"), "utf-8")).toBe("from-host\n");
    const saved = readRecord(rec.id)!;
    expect(saved.code).toBe(3);
    expect(saved.outputsApplied).toBe(true);
    expect(saved.reservedWhy).toBe("part of the job the host is kept for");
    for (const k of ["snapshotMs", "pushMs", "submitMs"]) expect(typeof saved.timings[k]).toBe("number");
    const state = runnerJson<RunStateWire>(["status", rec.id]);
    expect(state.deps).toMatchObject({ warm: false });
    expect(state.timings.runMs).toBeGreaterThanOrEqual(0);
    git(laptop, "checkout", "-q", "--", "gen.txt", "src.txt");
  }, 60_000);

  test("a record names the session that started it, or the checkout when there was none", async () => {
    const names = Object.keys(process.env).filter((k) => /SESSION|THREAD_ID|ANTIGRAVITY_CONVERSATION/.test(k));
    const kept = names.map((k) => [k, process.env[k]!] as const);
    try {
      for (const k of names) delete process.env[k];
      const alone = await start(["true"]);
      process.env.CODECAST_SESSION_ID = "a-session";
      const mine = await start(["true"]);
      expect([readRecord(alone.id)?.caller, readRecord(mine.id)?.caller]).toEqual([alone.seedCwd, "a-session"]);
      for (const r of [alone, mine]) await awaitRun(t, r, capture(), { quiet: true });
    } finally {
      delete process.env.CODECAST_SESSION_ID;
      for (const [k, v] of kept) process.env[k] = v;
    }
  }, 60_000);

  test("a second run reuses the warm dependency tree, and notes print unless quiet", async () => {
    const rec = await start(["bash", "gen.sh"]);
    const io = capture();
    expect(await awaitRun(t, rec, io)).toBe(0);
    expect(io.stderr()).toContain("deps warm");
    expect(runnerJson<RunStateWire>(["status", rec.id]).deps).toMatchObject({ warm: true });
    git(laptop, "checkout", "-q", "--", "gen.txt");
  }, 60_000);

  test("a tracked output edited here during the run is never overwritten: it is diverted and the run exits 75", async () => {
    const rec = await start(["bash", "gen.sh"], { SLEEP: "2" });
    const io = capture();
    const waiting = awaitRun(t, rec, io, { quiet: true });
    fs.writeFileSync(path.join(laptop, "gen.txt"), "edited here\n");
    expect(await waiting).toBe(75);
    expect(io.stderr()).toContain("1 output file changed here during the run and was not overwritten (gen.txt)");
    expect(fs.readFileSync(path.join(laptop, "gen.txt"), "utf-8")).toBe("edited here\n");
    const diverted = path.join(process.env.CAST_RUN_LOCAL_DIR!, rec.id, "outputs", "gen.txt");
    expect(fs.readFileSync(diverted, "utf-8")).toBe("from-host\n");
    git(laptop, "checkout", "-q", "--", "gen.txt");
  }, 60_000);

  test("submit is idempotent by run id, and a cancel that beats its submit is honoured", async () => {
    const rec = await start(["bash", "gen.sh"]);
    const spec = JSON.parse(fs.readFileSync(path.join(host, ".codecast", "run", "runs", rec.id, "spec.json"), "utf-8"));
    const again = runnerJson<{ accepted: boolean; duplicate?: boolean }>(["submit"], JSON.stringify(spec));
    expect(again).toMatchObject({ accepted: true, duplicate: true });
    await awaitRun(t, rec, capture(), { quiet: true });
    git(laptop, "checkout", "-q", "--", "gen.txt");

    runnerJson(["cancel", "rbeforesubmit1"]);
    const late = runnerJson<{ accepted: boolean; error?: string }>(["submit"], JSON.stringify({ ...spec, id: "rbeforesubmit1" }));
    expect(late).toEqual({ accepted: false, error: "cancelled before it started" });
  }, 60_000);

  test("cancel stops a running command and the run ends 130", async () => {
    const rec = await start(["bash", "-c", "echo started; sleep 30"]);
    await pollUntil(() => runnerJson<RunStateWire>(["status", rec.id]).phase === "running", "the run starts", { ms: 20_000, every: 200 });
    runnerJson(["cancel", rec.id]);
    expect(await awaitRun(t, rec, capture(), { quiet: true })).toBe(130);
  }, 60_000);

  test("following again resumes at the byte offsets already printed", async () => {
    const rec = await start(["bash", "-c", "printf 'aaa\\nbbb\\n'; printf 'eee\\n' >&2"]);
    await awaitRun(t, rec, capture(), { quiet: true });
    const io = capture();
    const end = await follow(t, rec.id, io, { offsets: [4, 2], quiet: true, signals: false });
    expect(end.kind).toBe("done");
    expect(io.stdout()).toBe("bbb\n");
    expect(io.stderr()).toBe("e\n");
  }, 60_000);

  test("a runner that dies mid-run is reported lost (70), never left hanging", async () => {
    const rec = await start(["bash", "-c", "sleep 30"]);
    await pollUntil(() => runnerJson<RunStateWire>(["status", rec.id]).phase === "running", "the run starts", { ms: 20_000, every: 200 });
    const state = runnerJson<RunStateWire>(["status", rec.id]);
    process.kill(state.pid!, "SIGKILL");
    process.kill(-state.cmdPid!, "SIGKILL");
    const io = capture();
    expect(await awaitRun(t, rec, io, { quiet: true })).toBe(70);
    expect(io.stderr()).toContain("cast: hint: the host runner stopped");
  }, 60_000);

  test("a command that exits while a child it leaked holds the pipes still finishes with its own code", async () => {
    const rec = await start(["bash", "-c", "sleep 60 & echo leaked; exit 0"]);
    const t0 = Date.now();
    const io = capture();
    expect(await awaitRun(t, rec, io, { quiet: true })).toBe(0);
    expect(io.stdout()).toBe("leaked\n");
    expect(Date.now() - t0).toBeLessThan(20_000);
  }, 60_000);

  test("a cancelled run brings no outputs back", async () => {
    const rec = await start(["bash", "gen.sh"], { SLEEP: "30" });
    await pollUntil(() => runnerJson<RunStateWire>(["status", rec.id]).phase === "running", "the run starts", { ms: 20_000, every: 200 });
    runnerJson(["cancel", rec.id]);
    expect(await awaitRun(t, rec, capture(), { quiet: true })).toBe(130);
    expect(runnerJson<RunStateWire>(["status", rec.id]).outputs).toEqual({ files: 0, bytes: 0 });
  }, 60_000);

  test("the shipped runner reads the platform at run time (bun --compile bakes process.platform into source)", () => {
    expect(runnerProgram().text).not.toMatch(/process\.(platform|arch)\b/);
  });

  test("the runner a compiled, minified CLI ships still runs on its own", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-run-compiled-"));
    try {
      fs.writeFileSync(path.join(dir, "probe.ts"), `import { hostRunnerSource } from ${JSON.stringify(path.join(import.meta.dir, "hostRunner.ts"))};\nprocess.stdout.write(hostRunnerSource());\n`);
      const built = spawnSync("bun", ["build", "--compile", "--minify", path.join(dir, "probe.ts"), "--outfile", path.join(dir, "probe")], { encoding: "utf-8" });
      expect(built.status).toBe(0);
      const source = spawnSync(path.join(dir, "probe"), [], { encoding: "utf-8" }).stdout;
      expect(source).not.toMatch(/process\.(platform|arch)\b/);
      fs.writeFileSync(path.join(dir, "runner.js"), source);
      const info = spawnSync("bun", [path.join(dir, "runner.js"), "info"], { encoding: "utf-8", env: { ...process.env, CAST_RUN_ROOT: path.join(dir, "root") } });
      expect(info.status).toBe(0);
      expect(JSON.parse(info.stdout).cpus).toBeGreaterThan(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a runner cut off on the way is refused and never saved; the whole one installs", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-run-home-"));
    try {
      const fresh = localTransport(home);
      const cut = fresh.run(runnerCommand(["info"]), { input: runnerProgram().text.slice(0, 2000), timeoutMs: 30_000 });
      expect(cut.status).toBe(71);
      expect(cut.stderr).toContain("the runner arrived incomplete");
      expect(fs.readdirSync(path.join(home, ".codecast", "run", "bin"))).toEqual([]);
      const whole = fresh.run(runnerCommand(["info"]), { input: runnerProgram().text, timeoutMs: 30_000 });
      expect(whole.status).toBe(0);
      expect(JSON.parse(whole.stdout.toString()).cpus).toBeGreaterThan(0);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("a submit whose first attempt died before writing state is taken as new, not reported accepted", async () => {
    const rec = await start(["true"]);
    await awaitRun(t, rec, capture(), { quiet: true });
    const spec = JSON.parse(fs.readFileSync(path.join(host, ".codecast", "run", "runs", rec.id, "spec.json"), "utf-8"));
    const id = "rdiedmidsubmit1";
    fs.mkdirSync(path.join(host, ".codecast", "run", "runs", id));
    const answer = runnerJson<{ accepted: boolean; duplicate?: boolean; state?: RunStateWire }>(["submit"], JSON.stringify({ ...spec, id, argv: ["true"] }));
    expect(answer.accepted).toBe(true);
    expect(answer.duplicate).toBeUndefined();
    expect(answer.state?.phase).toBeDefined();
  }, 60_000);

  test("prep keeps the bookmark of a branch that went from the checkout, whatever fetch.prune says", () => {
    const want = path.join(root, "bookmarks");
    git(root, "init", "-q", "-b", "main", want);
    git(want, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    git(want, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(want, "update-ref", "refs/remotes/origin/gone", "HEAD");
    const { repo } = runnerJson<{ repo: string }>(["prep", want]);
    git(want, "update-ref", "-d", "refs/remotes/origin/gone");
    for (const key of ["fetch.prune", "remote.origin.prune"]) git(repo, "config", key, "true");
    runnerJson(["prep", want]);
    expect(git(repo, "for-each-ref", "--format=%(refname)", "refs/remotes")).toBe("refs/remotes/origin/gone\nrefs/remotes/origin/main");
  });

  const setting = (repo: string, key: string) => spawnSync("git", ["-C", repo, "config", "--local", "--get-all", key], { encoding: "utf-8" }).stdout.trim();
  const settings = (repo: string) => ["gc.auto", "maintenance.auto", "gc.pruneExpire"].map((k) => setting(repo, k));

  test("prep switches git's own clean-up off: before the first fetch, once in an old mirror, never over a value set by hand", () => {
    // Every git the runner starts, with what the mirror's config held at that moment.
    const bin = fs.mkdtempSync(path.join(root, "bin-"));
    const real = Bun.which("git")!;
    const calls = path.join(bin, "calls");
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *" fetch "*) echo "fetch $("${real}" -C "$2" config --local --get-regexp '^(gc|maintenance)\\.' | sort | tr '\\n' ' ')" >> "${calls}" ;; *"config --local gc"*|*"config --local maint"*) echo "write $*" >> "${calls}" ;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const prep = (want: string) => {
      fs.rmSync(calls, { force: true });
      const was = process.env.PATH;
      process.env.PATH = `${bin}:${was}`;
      try {
        const { repo } = runnerJson<{ repo: string }>(["prep", want]);
        return { repo, calls: fs.existsSync(calls) ? fs.readFileSync(calls, "utf-8").trim().split("\n").map((l) => l.trim()) : [] };
      } finally { process.env.PATH = was; }
    };
    const off = ["0", "false", "never"];
    const want = path.join(root, "settled");
    git(root, "init", "-q", "-b", "main", want);
    git(want, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    const first = prep(want);
    // The clone itself writes them, so nothing is left to write before the fetch.
    expect(first.calls).toEqual(["fetch gc.auto 0 gc.pruneexpire never maintenance.auto false"]);
    expect(settings(first.repo)).toEqual(off);

    for (const key of ["gc.auto", "maintenance.auto", "gc.pruneExpire"]) git(first.repo, "config", "--unset", key);
    const old = prep(want);
    expect(old.calls.map((l) => l.split(" ")[0])).toEqual(["write", "write", "write", "fetch"]);
    expect(old.calls[3]).toBe("fetch gc.auto 0 gc.pruneexpire never maintenance.auto false");
    expect(prep(want).calls.map((l) => l.split(" ")[0])).toEqual(["fetch"]);
    expect(settings(first.repo)).toEqual(off);

    git(first.repo, "config", "gc.auto", "500");
    git(first.repo, "config", "--unset", "gc.pruneExpire");
    prep(want);
    expect(settings(first.repo)).toEqual(["500", "false", "never"]);

    // No checkout to clone: the empty mirror has them as well.
    expect(settings(prep(path.join(root, "nowhere")).repo)).toEqual(off);

    // The others lying there, which no run asked for: one another program made, one put aside. An older runner's prep takes
    // gc.auto out again, so the next pass writes it back.
    const beside = ["host-run-seed-0a1b2c.git", "settled.git.kept-1"].map((n) => path.join(path.dirname(first.repo), n));
    for (const at of beside) git(root, "init", "-q", "--bare", at);
    git(beside[1]!, "config", "maintenance.auto", "true");
    prep(want);
    expect(beside.map(settings)).toEqual([off, ["0", "true", "never"]]);
    git(beside[0]!, "config", "--unset", "gc.auto");
    prep(want);
    expect(settings(beside[0]!)).toEqual(off);
  }, 60_000);

  test("an old mirror takes the borrowed objects in only where the machine is known not to be kept for its records, and drops nothing", () => {
    const want = path.join(root, "borrowed");
    git(root, "init", "-q", "-b", "main", want);
    git(want, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "one");
    const { repo } = runnerJson<{ repo: string }>(["prep", want]);
    fs.renameSync(repo, `${repo}.new`);
    git(root, "clone", "-q", "--bare", "--shared", want, repo);
    const unreferenced = (message: string) => git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", "-m", message, "HEAD^{tree}");
    // One in a pack, one loose; no name leads to either.
    const packed = unreferenced("packed");
    git(repo, "update-ref", "refs/heads/passing", packed);
    git(repo, "repack", "-q", "-a", "-d", "-l");
    git(repo, "update-ref", "-d", "refs/heads/passing");
    const loose = unreferenced("loose");
    const alternates = path.join(repo, "objects", "info", "alternates");
    const objects = () => fs.readdirSync(path.join(repo, "objects"), { recursive: true }).map(String).sort();
    const before = objects();
    try {
      for (const label of ["records, until further notice", "unread"]) {
        hostReservation(label);
        runnerJson(["prep", want]);
        expect(objects()).toEqual(before);
        expect(fs.existsSync(alternates)).toBe(true);
        expect(settings(repo)).toEqual(["0", "false", "never"]);
      }
      hostReservation("build line");
      runnerJson(["prep", want]);
      expect(fs.existsSync(alternates)).toBe(false);
      expect(objects()).not.toEqual(before);
      for (const sha of [packed, loose, "HEAD"]) expect(git(repo, "cat-file", "-t", sha)).toBe("commit");
    } finally {
      hostReservation(null);
    }
  }, 60_000);

  const holdList = (text: string) => fs.writeFileSync(path.join(host, ".codecast", "host-trees.json"), text);
  const free = () => { fs.rmSync(path.join(host, ".codecast", "host-trees.json"), { force: true }); hostReservation(null); };
  // Each way a host may clear nothing; every name has a length of its own, which the made-up ids below use.
  const HOLDS: Array<[string, () => void]> = [
    ["a host", () => holdList(JSON.stringify({ hold: { host: "records are being kept" } }))],
    ["an unreadable", () => holdList("{ not json")],
    ["a records machine's", () => hostReservation("records, until further notice")],
    ["an unread reservation's", () => hostReservation("unread")],
  ];

  test.each(HOLDS)("%s hold keeps old run folders, snapshots and runners and still settles a lost run; unheld they go", async (what, hold) => {
    const [OLD, LOST, DIED] = ["roldfinished", "rlostlongago", "rdiedmidsubmit"].map((id) => `${id}${what.length}`);
    const runs = path.join(host, ".codecast", "run", "runs");
    // Snapshots land in the repository the runner answered with (a mirror of its own), named in every spec.
    const earlier = await start(["true"]);
    await awaitRun(t, earlier, capture(), { quiet: true });
    const repo = JSON.parse(fs.readFileSync(path.join(runs, earlier.id, "spec.json"), "utf-8")).repo as string;
    const longAgo = Date.now() - 3 * 86_400_000;
    const place = (id: string, state: Partial<RunStateWire>) => {
      fs.mkdirSync(path.join(runs, id));
      fs.writeFileSync(path.join(runs, id, "state.json"), JSON.stringify({ id, host: "h", createdAt: longAgo, timings: {}, ...state }));
    };
    const oldRunner = path.join(host, ".codecast", "run", "bin", "0ld.js");
    const ref = (id: string) => `refs/codecast/run/${id}`;
    const refs = () => git(host, "-C", repo, "for-each-ref", "--format=%(refname)", "refs/codecast/run/");
    // A dependency tree of another repository, unused for longer than a week.
    const tree = path.join(host, ".codecast", "run", "deps", String(what.length).padStart(24, "0"));
    fs.mkdirSync(tree, { recursive: true });
    fs.writeFileSync(path.join(tree, ".cast-golden.json"), JSON.stringify({ lastUsed: longAgo - 7 * 86_400_000, repo: "/elsewhere" }));
    hold();
    try {
      place(OLD, { phase: "done", finishedAt: longAgo, code: 0 });
      place(LOST, { phase: "queued" });
      git(host, "-C", repo, "update-ref", ref(OLD), earlier.sha);
      fs.writeFileSync(oldRunner, "");
      fs.utimesSync(oldRunner, new Date(longAgo - 7 * 86_400_000), new Date(longAgo - 7 * 86_400_000));
      const held = await start(["true"]);
      expect(await awaitRun(t, held, capture(), { quiet: true })).toBe(0);
      await pollUntil(() => runnerJson<RunStateWire>(["status", LOST]).phase === "done", "the lost run to be settled", { ms: 20_000, every: 200 });
      expect([OLD, LOST, held.id].map((id) => fs.existsSync(path.join(runs, id)))).toEqual([true, true, true]);
      expect(refs()).toContain(ref(OLD));
      expect(refs()).toContain(ref(held.id));
      expect([oldRunner, tree].map((p) => fs.existsSync(p))).toEqual([true, true]);

      const died = DIED;
      const spec = JSON.parse(fs.readFileSync(path.join(runs, held.id, "spec.json"), "utf-8"));
      fs.mkdirSync(path.join(runs, died));
      fs.writeFileSync(path.join(runs, died, "submit.pid"), "0");
      expect(runnerJson<{ accepted: boolean }>(["submit"], JSON.stringify({ ...spec, id: died, argv: ["true"] })).accepted).toBe(true);
      expect(fs.readdirSync(runs).filter((n) => n.startsWith(`${died}.kept-`))).toHaveLength(1);

      free();
      const cleared = await start(["true"]);
      expect(await awaitRun(t, cleared, capture(), { quiet: true })).toBe(0);
      await pollUntil(() => !fs.existsSync(path.join(runs, OLD)) && !refs().includes(ref(OLD)) && !fs.existsSync(tree), "the old run and tree to go", { ms: 20_000, every: 200 });
      expect(fs.existsSync(oldRunner)).toBe(false);
    } finally {
      free();
    }
  }, 120_000);

  test.each(HOLDS)("%s hold: prep fetches, repacks and removes nothing in a mirror; unheld it takes the borrowed objects in", (what, hold) => {
    const want = path.join(root, `mirror-${what.length}`);
    const commit = (message: string) => { git(want, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", message); git(want, "update-ref", "refs/remotes/origin/main", "HEAD"); return git(want, "rev-parse", "HEAD"); };
    git(root, "init", "-q", "-b", "main", want);
    commit("one");
    const { repo } = runnerJson<{ repo: string }>(["prep", want]);
    // As an older runner left it: objects borrowed from the checkout, and a pack of its own.
    fs.renameSync(repo, `${repo}.new`);
    git(root, "clone", "-q", "--bare", "--shared", want, repo);
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "update-ref", "refs/codecast/run/rold", git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", "-m", "kept", "HEAD^{tree}"));
    git(repo, "repack", "-q", "-d");
    const alternates = path.join(repo, "objects", "info", "alternates");
    const newer = commit("two");
    // All of the mirror but its settings, where only git's own tidying is switched off.
    const all = () => fs.readdirSync(repo, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== "config").map((e) => path.join(e.parentPath, e.name)).sort().map((p) => `${p} ${fs.statSync(p).mtimeMs} ${fs.readFileSync(p).toString("base64")}`);
    const before = all();
    expect(before.some((l) => l.includes(".pack "))).toBe(true);
    const upstream = path.join(root, `upstream-${what.length}.git`);
    git(root, "clone", "-q", "--bare", want, upstream);
    git(want, "remote", "add", "origin", upstream);
    // On origin alone, so a mirror that may fetch goes and gets it.
    const there = git(upstream, "-c", "user.email=t@t", "-c", "user.name=t", "commit-tree", "-m", "three", "-p", newer, "HEAD^{tree}");
    git(upstream, "update-ref", "refs/heads/main", there);
    hold();
    try {
      expect(runnerJson<{ hasBase: boolean }>(["prep", want, "", there]).hasBase).toBe(false);
      expect(all()).toEqual(before);
      expect(fs.existsSync(alternates)).toBe(true);
      expect(settings(repo)).toEqual(["0", "false", "never"]);
      // A mirror half made is put aside, not removed.
      fs.renameSync(path.join(repo, "HEAD"), path.join(repo, "HEAD.away"));
      runnerJson(["prep", want]);
      const aside = fs.readdirSync(path.dirname(repo)).filter((n) => n.startsWith(`${path.basename(repo)}.kept-`));
      expect(aside).toHaveLength(1);
      fs.renameSync(repo, `${repo}.second`);
      fs.renameSync(path.join(path.dirname(repo), aside[0]), repo);
      fs.renameSync(path.join(repo, "HEAD.away"), path.join(repo, "HEAD"));
    } finally {
      free();
    }
    expect(runnerJson<{ hasBase: boolean }>(["prep", want, "", there]).hasBase).toBe(true);
    expect(fs.existsSync(alternates)).toBe(false);
    expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(there);
    expect(git(repo, "cat-file", "-t", "refs/codecast/run/rold")).toBe("commit");
    expect(settings(repo)).toEqual(["0", "false", "never"]);
  }, 60_000);

  test("a host whose shell prints at startup is reported, not silently swallowed", async () => {
    const rec = await start(["bash", "-c", "echo real-output"]);
    const noisy: Transport = { ...t, stream: (command) => t.stream(`echo "Welcome to the host"; ${command}`) };
    const io = capture();
    expect(await awaitRun(noisy, rec, io, { quiet: true })).toBe(70);
    expect(io.stderr()).toContain("is not the runner's");
    expect(await awaitRun(t, rec, capture(), { quiet: true })).toBe(0);
  }, 60_000);

  test("only declared outputs land here, whatever the host's tarball holds", async () => {
    const rec = await start(["bash", "gen.sh"]);
    await pollUntil(() => runnerJson<RunStateWire>(["status", rec.id]).phase === "done", "the run finishes", { ms: 20_000, every: 200 });
    const runDir = path.join(host, ".codecast", "run", "runs", rec.id);
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-run-tamper-"));
    spawnSync("tar", ["-xzf", path.join(runDir, "outputs.tgz"), "-C", stage]);
    fs.writeFileSync(path.join(stage, "src.txt"), "rewritten by the host\n");
    spawnSync("tar", ["-czf", path.join(runDir, "outputs.tgz"), "-C", stage, "."]);
    fs.rmSync(stage, { recursive: true, force: true });
    const io = capture();
    expect(await awaitRun(t, rec, io, { quiet: true })).toBe(70);
    expect(fs.readFileSync(path.join(laptop, "src.txt"), "utf-8")).toBe("committed\n");
    expect(fs.readFileSync(path.join(laptop, "out", "a.txt"), "utf-8")).toBe("artifact\n");
    expect(io.stderr()).toContain("src.txt (not a declared output)");
    git(laptop, "checkout", "-q", "--", "gen.txt");
  }, 60_000);

  test("a failure on a file git ignores names it", async () => {
    fs.writeFileSync(path.join(laptop, ".env"), "A=1\n");
    const rec = await start(["bash", "-c", "source .env"]);
    const io = capture();
    expect(await awaitRun(t, rec, io, { quiet: true })).toBe(1);
    expect(io.stderr()).toContain("cast: hint: .env exists here but git ignores it");
    fs.rmSync(path.join(laptop, ".env"));
  }, 60_000);
});

describe("pure pieces", () => {
  const job = (argv: string[]) => ({ name: argv.join(" "), argv, outputs: [] });

  test("cast check needs no manifest entry: its watchers stay up between runs", () => {
    expect(planRun(laptop, ["cast", "check", "cli"]).job).toMatchObject({ name: "cast check", keepDaemons: true, memoryGb: 8 });
  });

  test("the longest matching argv prefix wins", () => {
    const jobs = [job(["bun"]), job(["bun", "test"]), job(["cast", "check"])];
    expect(matchJob(jobs, ["bun", "test", "x.test.ts"])?.name).toBe("bun test");
    expect(matchJob(jobs, ["bun", "run", "x"])?.name).toBe("bun");
    expect(matchJob(jobs, ["cast"])).toBeUndefined();
  });

  test("an unknown device id after --host cannot become the command and swallow --dry-run", () => {
    for (const id of ["abcdef12", "abcdef1234567890"]) {
      expect(() => parseRunArgs(["--host", id, "--dry-run"], (word) => registeredHostId(word, []))).toThrow(`no cloud host ${id} is registered`);
    }
  });

  test("only an unambiguous device id selects a registered host", () => {
    const hosts = [{ id: "i-1", deviceId: "abcdef1234567890" }];
    const resolve = (word: string) => registeredHostId(word, hosts);
    for (const id of ["abcdef12", "abcdef1234567890"]) {
      expect(parseRunArgs(["--host", id, "--dry-run", "bun"], resolve)).toEqual({
        flags: { env: {}, host: "i-1", dryRun: true }, rest: ["bun"], consumed: 3,
      });
    }
    hosts.push({ id: "i-2", deviceId: "abcdef1234567891" });
    expect(() => parseRunArgs(["--host", "abcdef12", "--dry-run"], resolve)).toThrow("no cloud host abcdef12 is registered");
  });

  test("our flags stop at -- or the first word; the command keeps its own", () => {
    const isHost = (w: string) => registeredHostId(w, [{ id: "i-1" }]);
    expect(parseRunArgs(["--host", "i-1", "--max-wait", "5", "--", "bun", "test", "--bail"], isHost)).toEqual({ flags: { env: {}, host: "i-1", maxWaitS: 5 }, rest: ["bun", "test", "--bail"], consumed: 5 });
    expect(parseRunArgs(["--host", "--", "x"], isHost).flags.host).toBe(true);
    expect(parseRunArgs(["--host", "bun", "test"], isHost)).toEqual({ flags: { env: {}, host: true }, rest: ["bun", "test"], consumed: 1 });
    expect(() => parseRunArgs(["--host", "typo-host", "--", "bun", "test"], isHost)).toThrow("no cloud host typo-host is registered");
    expect(parseRunArgs(["--max-wait=5", "bun", "test", "--timeout=5000"], isHost)).toEqual({ flags: { env: {}, maxWaitS: 5 }, rest: ["bun", "test", "--timeout=5000"], consumed: 1 });
    expect(parseRunArgs(["--host=i-1", "--max-wait=5", "bun"], isHost).flags).toEqual({ env: {}, host: "i-1", maxWaitS: 5 });
    expect(() => parseRunArgs(["--env", "HOME", "x"])).toThrow("the host keeps its own");
    expect(parseRunArgs(["bun", "test", "--host"]).rest).toEqual(["bun", "test", "--host"]);
    process.env.CAST_RUN_TEST_VAR = "here";
    expect(parseRunArgs(["--env", "A=b=c", "--env", "CAST_RUN_TEST_VAR", "--", "x"]).flags.env).toEqual({ A: "b=c", CAST_RUN_TEST_VAR: "here" });
    expect(() => parseRunArgs(["--bail", "x"])).toThrow("unknown option --bail");
  });

  test("the command's own flags are shielded from cast's (node --version runs node)", () => {
    const argv = ["bun", "cast", "run", "-q", "node", "--version"];
    shieldCommandArgv(argv);
    expect(argv).toEqual(["bun", "cast", "run", "-q", "--", "node", "--version"]);
    const verb = ["bun", "cast", "run", "show", "rabc123", "--json"];
    shieldCommandArgv(verb);
    expect(verb).toEqual(["bun", "cast", "run", "show", "rabc123", "--json"]);
    const eqFlags = ["bun", "cast", "run", "--max-wait=5", "bun", "test", "--bail=1"];
    shieldCommandArgv(eqFlags);
    expect(eqFlags).toEqual(["bun", "cast", "run", "--max-wait=5", "--", "bun", "test", "--bail=1"]);
    const cmdEq = ["bun", "cast", "run", "bun", "test", "--timeout=5000"];
    shieldCommandArgv(cmdEq);
    expect(cmdEq).toEqual(["bun", "cast", "run", "--", "bun", "test", "--timeout=5000"]);
    const inner = ["bun", "cast", "run", "git", "log", "-h", "--", "path"];
    shieldCommandArgv(inner);
    expect(inner).toEqual(["bun", "cast", "run", "--", "git", "log", "-h", "--", "path"]);
    const already = ["bun", "cast", "run", "--", "x", "--version"];
    shieldCommandArgv(already);
    expect(already).toEqual(["bun", "cast", "run", "--", "x", "--version"]);
  });

  test("a verb's flags work before or after the run id", () => {
    expect(parseVerbArgs(["rabc123", "--json"])).toEqual({ flags: { env: {}, json: true }, rest: ["rabc123"] });
    expect(parseVerbArgs(["--max-wait", "60", "rabc123"])).toEqual({ flags: { env: {}, maxWaitS: 60 }, rest: ["rabc123"] });
    expect(parseVerbArgs(["rabc123", "--max-wait", "60"]).flags.maxWaitS).toBe(60);
  });

  test("hosts: the last one used keeps the run while it has room; otherwise least load per core", () => {
    const info = (o: Partial<HostInfoWire>): HostInfoWire => ({ host: "h", cpus: 16, memAvailGb: 50, memTotalGb: 60, load1: 1, active: 0, queued: 0, slots: 8, ...o });
    const a = { host: { id: "a" }, info: info({ load1: 8 }) };
    const b = { host: { id: "b" }, info: info({ load1: 1 }) };
    const full = { host: { id: "c" }, info: info({ memAvailGb: 2 }) };
    expect(pickHost([a, b], 4)?.host.id).toBe("b");
    expect(pickHost([a, b], 4, "a")?.host.id).toBe("a");
    expect(pickHost([{ ...a, info: info({ load1: 40 }) }, b], 4, "a")?.host.id).toBe("b");
    expect(pickHost([full], 4)).toBeUndefined();
  });

  test("ignored-path hint maps the host's slot paths back and skips what git tracks", () => {
    const rec = { seedCwd: laptop, cwdRel: "" };
    fs.writeFileSync(path.join(laptop, ".env"), "x");
    try {
      const text = `Error: ENOENT: no such file or directory, open '/home/u/.codecast/run/slots/0123456789/2/.env'\ncat: src.txt: No such file or directory\n`;
      expect(ignoredPathsIn(text, rec)).toEqual([".env"]);
    } finally {
      fs.rmSync(path.join(laptop, ".env"));
    }
  });
});
