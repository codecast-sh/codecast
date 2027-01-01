import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fetchRemote, removeDeadKeeps, waitAtMost } from "./gitFetch.js";
import { git as gitWithLimit, resetGitPlaneState, sweepGitPlane, type GitPlaneDeps, type RepoPlaneState } from "./gitPlane.js";
import { stopGitGroups } from "./gitGroup.js";
import { originHead } from "./lineDeploy.js";
import { snapshotProcessTableAsync } from "./processTable.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { ownReservationIs } from "./test-helpers/ownReservation.js";

// Real git against a real origin, with an index-pack that has read the whole pack and is slow to store it: where a far
// behind repository spends its time, and where a too short limit used to kill git.
setDefaultTimeout(60_000);

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const MINUTE = 60_000;

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).trim();

let dir: string;
beforeEach(() => {
  ownReservationIs(null);
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitfetch-")));
  resetGitPlaneState();
});
afterEach(() => {
  stopGitGroups();
  delete process.env.GIT_EXEC_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A clone one large commit behind an origin, whose fetched pack is stored once `release` is called. */
function behind(name = "clone") {
  const at = path.join(dir, name);
  const src = path.join(at, "src"), origin = path.join(at, "origin.git"), clone = path.join(at, "clone");
  fs.mkdirSync(src, { recursive: true });
  git(src, "init", "-q", "-b", "main");
  git(src, "config", "user.email", "t@t");
  git(src, "config", "user.name", "t");
  git(src, "commit", "-q", "--allow-empty", "-m", "root");
  execFileSync("git", ["clone", "-q", "--bare", src, origin]);
  execFileSync("git", ["clone", "-q", origin, clone]);
  // Past fetch.unpackLimit (100 objects), so git keeps the pack rather than unpacking it.
  const more = (label: string) => {
    for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(src, `f${i}`), `${label} ${i}\n`);
    git(src, "add", "-A");
    git(src, "commit", "-q", "-m", label);
    git(src, "push", "-q", origin, "main");
  };
  more("large");
  const downloads = path.join(at, "downloads"), indexing = path.join(at, "indexing"), open = path.join(at, "open");
  for (const f of [downloads, indexing]) fs.writeFileSync(f, "");
  const ssh = path.join(at, "ssh");
  fs.writeFileSync(ssh, `#!/bin/sh\nexec ${REAL_GIT} upload-pack ${origin}\n`, { mode: 0o755 });
  // git looks for the git it runs its helpers with in GIT_EXEC_PATH first.
  const bin = path.join(dir, "bin");
  if (!fs.existsSync(bin)) {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh
case " $* " in *" --keep=fetch-pack "*) ;; *) exec ${REAL_GIT} "$@" ;; esac
at=$(dirname "$(${REAL_GIT} rev-parse --path-format=absolute --git-common-dir)")/..
printf x >> "$at/downloads"
cat > "$at/pack.$$"
printf x >> "$at/indexing"
while [ ! -e "$at/open" ]; do [ -e "$at/busy" ] || sleep 0.05; done
exec ${REAL_GIT} "$@" < "$at/pack.$$"
`, { mode: 0o755 });
    process.env.GIT_EXEC_PATH = bin;
  }
  git(clone, "remote", "set-url", "origin", "ssh://git@origin.test/repo.git");
  git(clone, "config", "core.sshCommand", ssh);
  git(clone, "config", "ssh.variant", "ssh");
  const packDir = path.join(clone, ".git/objects/pack");
  const files = (ext: string) => fs.readdirSync(packDir).filter((f) => f.endsWith(ext));
  return {
    src, origin, clone, packDir, more,
    keeps: () => files(".keep"),
    packs: () => files(".pack"),
    downloads: () => fs.readFileSync(downloads, "utf-8").length,
    indexing: () => fs.readFileSync(indexing, "utf-8").length,
    release: () => fs.writeFileSync(open, ""),
    upToDate: () => git(clone, "rev-parse", "origin/main") === git(src, "rev-parse", "main"),
    record: path.join(clone, ".git/codecast/fetch.json"),
  };
}
const downloaded = (r: ReturnType<typeof behind>, n = 1) => pollUntil(() => r.indexing() >= n, "the pack to arrive", { ms: 30_000, every: 20 });

const deps = (over: Partial<GitPlaneDeps> = {}) => ({ usable: [] as string[], resolveCanonical: async () => undefined, onRemoteUsable: () => {}, log: () => {}, refreshReservation: async () => {}, ...over });
const sweep = (roots: string[], now: number, d: GitPlaneDeps): Promise<RepoPlaneState[]> =>
  sweepGitPlane(roots.map((root) => ({ root, conversationIds: ["c"] })), d, now);

describe.skipIf(process.platform === "win32")("a fetch that outlives its limit", () => {
  // git alone killed, as execFile's timeout did it.
  const killGit = async (r: ReturnType<typeof behind>, signal: NodeJS.Signals) => {
    const row = (await snapshotProcessTableAsync()).find((p) => p.command.replace(/^\S*\/(?=git )/, "").startsWith(`git -C ${r.clone} fetch`)); // a Mac's git shows its full path
    process.kill(row!.pid, signal);
  };

  test("killed alone, git leaves the pack and its .keep, and the next fetch downloads it again", async () => {
    const r = behind();
    for (const n of [1, 2]) {
      fs.rmSync(path.join(dir, "clone/open"), { force: true });
      const killed = gitWithLimit(r.clone, ["fetch", "origin", "--quiet", "--prune"]).then(() => false, () => true);
      await downloaded(r, n);
      await killGit(r, "SIGTERM");
      r.release();
      expect(await killed).toBe(true);
      await pollUntil(() => r.keeps().length === n, "index-pack to store the pack alone", { ms: 30_000, every: 20 });
      expect(r.packs()).toHaveLength(n);
      expect(r.downloads()).toBe(n);
      r.more(`more ${n}`);
    }
    expect(r.upToDate()).toBe(false);
  });

  test("killed by something else, it takes its index-pack and its .keep along", async () => {
    const r = behind();
    const run = fetchRemote(r.clone, ["origin", "--quiet"]);
    await downloaded(r);
    await killGit(r, "SIGKILL");
    expect(await run).toMatchObject({ ok: false, timedOut: false });
    r.release();
    expect(await fetchRemote(r.clone, ["origin", "--quiet"])).toMatchObject({ ok: true });
    expect(r.keeps()).toEqual([]);
    expect(r.packs()).toHaveLength(1);
  });

  test("ended by its own limit, leaves neither a .keep nor a process that would write one", async () => {
    const r = behind();
    const run = fetchRemote(r.clone, ["origin", "--quiet"], { limitMs: 6_000 });
    await downloaded(r);
    expect(await run).toMatchObject({ ok: false, timedOut: true });
    r.release();
    expect((await snapshotProcessTableAsync()).filter((p) => p.command.includes("index-pack") && p.command.includes(dir))).toEqual([]);
    expect(r.keeps()).toEqual([]);
    expect(fs.existsSync(r.record)).toBe(false);
  });

  test("a sweep waits longer after each such failure instead of downloading again", async () => {
    const r = behind();
    const d = deps({ fetchLimitMs: 3_000, fetchWaitMs: 40_000 });
    const t0 = Date.now();
    const [first] = await sweep([r.clone], t0, d);
    expect(first.fetch_ok).toBe(false);
    expect(first.error).toContain("ended after");
    const tries = r.downloads();
    expect(tries).toBe(1);
    await sweep([r.clone], t0 + 4 * MINUTE, d);
    expect(r.downloads()).toBe(tries);
    r.more("moved on"); // a new download, rather than git finding the first one's pack
    await sweep([r.clone], t0 + 6 * MINUTE, d);
    expect(r.downloads()).toBe(2);
    await sweep([r.clone], t0 + 14 * MINUTE, d); // the second wait is ten minutes
    expect(r.downloads()).toBe(2);
    expect(r.keeps()).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("a slow fetch", () => {
  test("goes on past the sweep that started it, once, for every worktree, holding up no other repository", async () => {
    const slow = behind("slow"), quick = behind("quick");
    quick.release();
    const tree = path.join(dir, "tree");
    git(slow.clone, "worktree", "add", "-q", "--detach", tree);
    const d = deps({ fetchWaitMs: 5_000 });
    const t0 = Date.now();
    const states = await sweep([slow.clone, tree, quick.clone], t0, d);
    expect(states.map((s) => s.fetch_ok)).toEqual([undefined, undefined, true]);
    expect(states[2].behind).toBe(1);
    await downloaded(slow);

    // Later sweeps find it running: they neither wait for it nor start another.
    const began = Date.now();
    await sweep([slow.clone, tree], t0 + 11 * MINUTE, d);
    expect(Date.now() - began).toBeLessThan(4_500);
    expect(slow.downloads()).toBe(1);

    slow.release();
    await pollUntil(() => !fs.existsSync(slow.record), "the fetch to finish", { ms: 30_000, every: 50 });
    const [after] = await sweep([slow.clone], t0 + 5 * MINUTE, d);
    expect(after).toMatchObject({ fetch_ok: true, behind: 1 });
    expect(slow.upToDate()).toBe(true);
    expect(slow.keeps()).toEqual([]);
    expect(slow.downloads()).toBe(1);
  });

  test("goes on after the process that stopped waiting for it has exited, and the next one waits its turn", async () => {
    const r = behind();
    const script = path.join(dir, "caller.ts");
    fs.writeFileSync(script, `import { fetchRemote, waitAtMost } from ${JSON.stringify(path.resolve(import.meta.dir, "gitFetch.ts"))};
console.log(JSON.stringify(await waitAtMost(fetchRemote(${JSON.stringify(r.clone)}, ["origin", "--quiet"]), 3000)) ?? "gave up");\n`);
    const out = spawnSync(process.execPath, [script], { encoding: "utf-8", timeout: 40_000 });
    expect(out.stdout.trim()).toBe("gave up");
    expect(out.status).toBe(0);
    await downloaded(r);
    const next = fetchRemote(r.clone, ["origin", "--quiet"]);
    expect(await waitAtMost(next, 1_500)).toBeUndefined();
    expect(r.downloads()).toBe(1);
    r.release();
    expect(await next).toMatchObject({ ok: true });
    expect(r.upToDate()).toBe(true);
    expect(r.downloads()).toBe(1);
    expect(r.keeps()).toEqual([]);
  });

  test("one that died with the process that ran it is cleaned up after by the next fetch", async () => {
    const r = behind();
    r.release();
    // Its id has since become the group of a program that is no fetch.
    const other = spawn("sh", ["-c", "sleep 50 & exit 0"], { detached: true, stdio: "ignore" });
    await new Promise((done) => other.once("exit", done));
    const dead = other.pid!;
    fs.mkdirSync(path.dirname(r.record), { recursive: true });
    fs.writeFileSync(r.record, JSON.stringify({ pid: dead, startedAt: Date.now(), limitMs: MINUTE }));
    fs.writeFileSync(path.join(r.packDir, "pack-1.keep"), `fetch-pack ${dead} on ${os.hostname()}\n`);
    expect(await fetchRemote(r.clone, ["origin", "--quiet"])).toMatchObject({ ok: true });
    expect(r.keeps()).toEqual([]);
    expect(fs.existsSync(r.record)).toBe(false);
    process.kill(-dead, "SIGKILL"); // throws had it been ended
  });
});

describe.skipIf(process.platform === "win32")("a fetch whose connection died without a word", () => {
  /** The first `n` connections hang where `how` says; later ones are answered. */
  const dies = (r: ReturnType<typeof behind>, how: "before any data" | "half way", n = 1) => {
    const real = git(r.clone, "config", "core.sshCommand"), calls = path.join(dir, "calls"), ssh = path.join(dir, "dies");
    fs.writeFileSync(calls, "");
    const part = how === "half way" ? `${REAL_GIT} upload-pack ${r.origin} | { dd bs=1 count=200000 2>/dev/null; exec sleep 600; }` : "exec sleep 600";
    fs.writeFileSync(ssh, `#!/bin/sh\nprintf x >> ${calls}\n[ $(wc -c < ${calls}) -gt ${n} ] && exec ${real} "$@"\n${part}\n`, { mode: 0o755 });
    git(r.clone, "config", "core.sshCommand", ssh);
    r.release();
    return () => fs.readFileSync(calls, "utf-8").length;
  };
  const big = (r: ReturnType<typeof behind>) => {
    delete process.env.GIT_EXEC_PATH; // git's own index-pack, at its own speed
    fs.writeFileSync(path.join(r.src, "big"), randomBytes(500_000));
    r.more("with a big file");
  };
  const reached = (calls: () => number) => pollUntil(() => calls() > 0, "the fetch to reach its transport", { ms: 20_000, every: 20 });

  test("gives its place up: a deploy's look at main right behind it gets the current one", async () => {
    const r = behind();
    const calls = dies(r, "before any data");
    const hung = fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 });
    await reached(calls);
    expect((await originHead(r.clone)).sha).toBe(git(r.src, "rev-parse", "main"));
    expect(await hung).toMatchObject({ ok: false, timedOut: true, received: false, stderr: expect.stringContaining("origin sent nothing") });
  });

  test("is told from a git that reads the repository's refs for longer than that before it downloads", async () => {
    const r = behind();
    r.release();
    const real = git(r.clone, "config", "core.sshCommand"), ssh = path.join(dir, "reads");
    fs.writeFileSync(ssh, `#!/bin/bash
(exec -a "git reads-refs" perl -e 'open F, "/dev/zero"; sysread F, $b, 65536 while 1') &
sleep 7; kill $!
exec ${real} "$@"
`, { mode: 0o755 });
    git(r.clone, "config", "core.sshCommand", ssh);
    expect(await fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 })).toMatchObject({ ok: true });
    expect(r.upToDate()).toBe(true);
  });

  test("settings for one fetch are part of what a joining caller must ask, and write nothing", async () => {
    const r = behind();
    const calls = dies(r, "before any data", 0); // every call reaches origin, and is counted
    const [a, b] = await Promise.all([fetchRemote(r.clone, ["origin", "--quiet"]), fetchRemote(r.clone, ["origin", "--quiet"])]);
    expect([a.ok, b.ok, calls()]).toEqual([true, true, 1]);
    r.more("again");
    const [c, d] = await Promise.all([fetchRemote(r.clone, ["origin", "--quiet"]), fetchRemote(r.clone, ["origin", "--quiet"], { config: ["gc.auto=0", "maintenance.auto=false"] })]);
    expect([c.ok, d.ok, calls()]).toEqual([true, true, 3]);
    expect(r.upToDate()).toBe(true);
    expect(() => git(r.clone, "config", "--local", "--get", "gc.auto")).toThrow();
  });

  test("a caller that joined it asks again for itself, once", async () => {
    const r = behind();
    const calls = dies(r, "before any data", 2);
    const hung = fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 });
    await reached(calls);
    const joined = fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 });
    expect(await joined).toMatchObject({ ok: false, timedOut: true });
    expect((await hung).ok).toBe(false);
    expect(calls()).toBe(2);
    expect(await fetchRemote(r.clone, ["origin", "--quiet"])).toMatchObject({ ok: true });
  });

  test("whose starter has exited is ended by the next in line", async () => {
    const r = behind();
    const calls = dies(r, "before any data");
    const script = path.join(dir, "caller.ts");
    fs.writeFileSync(script, `import { fetchRemote, waitAtMost } from ${JSON.stringify(path.resolve(import.meta.dir, "gitFetch.ts"))};
await waitAtMost(fetchRemote(${JSON.stringify(r.clone)}, ["origin", "--quiet"], { idleMs: 4000 }), 1500);\n`);
    expect(spawnSync(process.execPath, [script], { timeout: 40_000 }).status).toBe(0);
    await reached(calls);
    const held = JSON.parse(fs.readFileSync(r.record, "utf-8"));
    // Recorded by a clock that has since been set back.
    fs.writeFileSync(r.record, JSON.stringify({ ...held, startedAt: Date.now() + 60 * MINUTE }));
    expect(await fetchRemote(r.clone, ["origin", "--quiet"])).toMatchObject({ ok: true });
    expect(r.upToDate()).toBe(true);
    expect((await snapshotProcessTableAsync()).filter((p) => p.pgid === held.pid)).toEqual([]);
  });

  test("half way through a pack is ended too, and counts as a download", async () => {
    const r = behind();
    big(r);
    dies(r, "half way");
    expect(await fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 })).toMatchObject({ ok: false, timedOut: true, received: true, stderr: expect.stringContaining("stood still") });
    expect(await fetchRemote(r.clone, ["origin", "--quiet"])).toMatchObject({ ok: true });
  });

  test("earns no wait: the next sweep asks again", async () => {
    const r = behind();
    const calls = dies(r, "before any data");
    const d = deps({ fetchIdleMs: 2_000, fetchWaitMs: 40_000 });
    const t0 = Date.now();
    expect((await sweep([r.clone], t0, d))[0].fetch_ok).toBe(false);
    expect((await sweep([r.clone], t0 + 1_000, d))[0].fetch_ok).toBe(true);
    expect(calls()).toBe(2);
  });

  /** A few objects, one of them large, sent by one process at 20 KB each 200 ms, `stopAt` bytes at most. */
  const trickled = async (r: ReturnType<typeof behind>, stopAt = Infinity) => {
    r.release();
    expect((await fetchRemote(r.clone, ["origin", "--quiet"])).ok).toBe(true);
    fs.writeFileSync(path.join(r.src, "big"), randomBytes(900_000));
    git(r.src, "add", "-A");
    git(r.src, "commit", "-q", "-m", "one big file");
    git(r.src, "push", "-q", r.origin, "main");
    const relay = path.join(dir, "relay.mjs"), ssh = path.join(dir, "trickle");
    fs.writeFileSync(relay, `import { spawn } from "node:child_process";
const up = spawn(${JSON.stringify(REAL_GIT)}, ["upload-pack", ${JSON.stringify(r.origin)}], { stdio: ["inherit", "pipe", "ignore"] });
let held = Buffer.alloc(0), pack = false, sent = 0;
up.stdout.on("data", (d) => {
  pack ||= d.includes("PACK");
  if (pack) held = Buffer.concat([held, d]); else process.stdout.write(d);
});
setInterval(() => {
  if (!held.length || sent >= ${stopAt === Infinity ? "Infinity" : stopAt}) return;
  process.stdout.write(held.subarray(0, 20000));
  sent += 20000;
  held = held.subarray(20000);
}, 200);
up.on("close", () => setInterval(() => held.length || process.exit(0), 50));
`);
    fs.writeFileSync(ssh, `#!/bin/sh\nexec "${process.execPath}" "${relay}"\n`, { mode: 0o755 });
    git(r.clone, "config", "core.sshCommand", ssh);
  };

  // Elsewhere ps shows hundredths of a second, which a window of 2s can still miss.
  test.skipIf(process.platform !== "linux")("is told from a small pack that comes slowly, with no file to watch", async () => {
    const r = behind();
    await trickled(r);
    const began = Date.now(), packs = r.packs();
    expect(await fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 })).toMatchObject({ ok: true });
    expect(Date.now() - began).toBeGreaterThan(7_000);
    expect(r.upToDate()).toBe(true);
    expect(r.packs()).toEqual(packs); // unpacked, not kept as a pack
  });

  test("half way through a small pack is ended too", async () => {
    const r = behind();
    await trickled(r, 200_000);
    expect(await fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 3_000 })).toMatchObject({ ok: false, timedOut: true, received: true, stderr: expect.stringContaining("stood still") });
  });

  test("is told from one that indexes a pack it has whole, which runs on", async () => {
    const r = behind();
    fs.writeFileSync(path.join(dir, "clone/busy"), "");
    const run = fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 3_000 });
    await downloaded(r);
    expect(await waitAtMost(run, 8_000)).toBeUndefined();
    r.release();
    expect(await run).toMatchObject({ ok: true });
  });

  test("is told from one that is slow but receiving, which runs on", async () => {
    const r = behind();
    big(r);
    const ssh = path.join(dir, "slow");
    fs.writeFileSync(ssh, `#!/bin/sh\n${REAL_GIT} upload-pack ${r.origin} | while :; do dd bs=1 count=40000 2>${dir}/dd; grep -q '^0+0' ${dir}/dd && exit; sleep 0.5; done\n`, { mode: 0o755 });
    git(r.clone, "config", "core.sshCommand", ssh);
    const began = Date.now();
    expect(await fetchRemote(r.clone, ["origin", "--quiet"], { idleMs: 2_000 })).toMatchObject({ ok: true });
    expect(Date.now() - began).toBeGreaterThan(5_000);
    expect(r.upToDate()).toBe(true);
  });
});

test("an offline machine asks on every sweep, and fetches on the first one after it is back", async () => {
  const r = behind();
  r.release();
  const ssh = git(r.clone, "config", "core.sshCommand");
  const offline = path.join(dir, "offline"), asked = path.join(dir, "asked");
  fs.writeFileSync(offline, `#!/bin/sh\nprintf x >> ${asked}\necho 'ssh: Could not resolve hostname origin.test' >&2\nexit 255\n`, { mode: 0o755 });
  git(r.clone, "config", "core.sshCommand", offline);
  const t0 = Date.now();
  for (const n of [0, 1, 2, 3, 4]) {
    expect((await sweep([r.clone], t0 + n * 5 * MINUTE, deps()))[0]).toMatchObject({ fetch_ok: false, needs_access: undefined });
    expect(fs.readFileSync(asked, "utf-8")).toHaveLength(n + 1);
  }
  git(r.clone, "config", "core.sshCommand", ssh);
  expect((await sweep([r.clone], t0 + 25 * MINUTE, deps()))[0].fetch_ok).toBe(true);
  expect(r.upToDate()).toBe(true);
});

test("a download cut off part way counts as one, whatever git says about it", async () => {
  const r = behind();
  fs.writeFileSync(path.join(r.src, "big"), randomBytes(500_000)); // a pack of several packets
  r.more("with a big file");
  fs.writeFileSync(path.join(dir, "clone/ssh"), `#!/bin/sh\n${REAL_GIT} upload-pack ${r.origin} | { dd bs=1 count=200000 2>/dev/null; kill $$; }\n`, { mode: 0o755 });
  delete process.env.GIT_EXEC_PATH; // git's own index-pack, at its own speed
  expect(await fetchRemote(r.clone, ["origin", "--quiet"])).toMatchObject({ ok: false, timedOut: false, received: true });
});

describe.skipIf(process.platform === "win32")("a fetch asked for while another runs", () => {
  test("asks the new origin when the remote's URL changed meanwhile", async () => {
    const r = behind(), other = behind("other");
    other.release();
    other.more("only on the new origin");
    const old = fetchRemote(r.clone, ["origin", "--quiet"]);
    await downloaded(r);
    git(r.clone, "remote", "set-url", "origin", `file://${other.origin}`);
    const moved = fetchRemote(r.clone, ["origin", "--quiet"]);
    expect(await waitAtMost(moved, 1_000)).toBeUndefined();
    r.release();
    expect(await moved).toMatchObject({ ok: true });
    expect(await moved).not.toBe(await old);
    expect(git(r.clone, "rev-parse", "origin/main")).toBe(git(other.src, "rev-parse", "main"));
  });

  test("takes its answer, unless it asked for a fresh one", async () => {
    const r = behind();
    const first = fetchRemote(r.clone, ["origin", "--quiet"]);
    await downloaded(r);
    const same = fetchRemote(r.clone, ["origin", "--quiet"]);
    expect(await waitAtMost(same, 1_500)).toBeUndefined(); // it has joined by then
    const fresh = fetchRemote(r.clone, ["origin", "--quiet"], { fresh: true });
    expect(await waitAtMost(fresh, 1_000)).toBeUndefined();
    r.release();
    expect(await same).toBe(await first);
    expect(await fresh).toMatchObject({ ok: true });
    expect(await fresh).not.toBe(await first);
  });
});

test("an auth wall is asked again on every sweep, and recovers on the first one after access is granted", async () => {
  const r = behind();
  r.release();
  const ssh = git(r.clone, "config", "core.sshCommand");
  const deny = path.join(dir, "deny");
  fs.writeFileSync(deny, "#!/bin/sh\necho 'git@origin.test: Permission denied (publickey).' >&2\nexit 255\n", { mode: 0o755 });
  git(r.clone, "config", "core.sshCommand", deny);
  const usable: string[] = [];
  const d = deps({ onRemoteUsable: (root) => usable.push(root) });
  const t0 = Date.now();
  for (const n of [0, 1, 2, 3]) expect((await sweep([r.clone], t0 + n * MINUTE, d))[0]).toMatchObject({ fetch_ok: false, needs_access: true });
  git(r.clone, "config", "core.sshCommand", ssh);
  const [state] = await sweep([r.clone], t0 + 4 * MINUTE, d);
  expect(state.fetch_ok).toBe(true);
  expect(state.needs_access).toBeUndefined();
  expect(usable).toEqual([r.clone]);
});

test("only a .keep of a dead fetch-pack on this host, made since, is removed", () => {
  const dead = spawnSync("true").pid!;
  const host = os.hostname();
  const put = (name: string, text: string, at?: Date) => {
    fs.writeFileSync(path.join(dir, name), text);
    if (at) fs.utimesSync(path.join(dir, name), at, at);
  };
  const since = Date.now();
  put("pack-dead.keep", `fetch-pack ${dead} on ${host}\n`);
  put("pack-dead.pack", "pack");
  put("pack-live.keep", `fetch-pack ${process.pid} on ${host}\n`);
  put("pack-elsewhere.keep", `fetch-pack ${dead} on elsewhere\n`);
  put("pack-push.keep", `receive-pack ${dead} on ${host}\n`);
  put("pack-person.keep", "");
  put("pack-noted.keep", "keep this one\n");
  put("pack-older.keep", `fetch-pack ${dead} on ${host}\n`, new Date(since - MINUTE));
  expect(removeDeadKeeps(dir, since)).toEqual(["pack-dead.keep"]);
  expect(fs.readdirSync(dir).sort()).toEqual(["pack-dead.pack", "pack-elsewhere.keep", "pack-live.keep", "pack-noted.keep", "pack-older.keep", "pack-person.keep", "pack-push.keep"]);
});
