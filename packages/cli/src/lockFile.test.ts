import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";
import { acquireFileLock, type LockWaitError, tryFileLockSync, withFileLockSync } from "./lockFile.js";

// The lock's whole job is exclusivity, and the way it used to lose it was
// subtle: create/write/close is three syscalls, so the winner of the O_EXCL
// race publishes an EMPTY file for a moment, and a loser that read that file as
// "no pid, therefore stale" would delete a LIVE holder's lock and take its own.
// A 4-process 15-round stress reproduced it 4 times while ct-49529 was wiring
// the reset-credit ledger onto this lock. These tests pin the three behaviours
// that fix has to keep straight: wait for a holder mid-write, still reclaim a
// real corpse, and never hand the lock to two callers at once.
let dir: string;
let lock: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lockfile-test-"));
  lock = path.join(dir, "x.lock");
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

// Out of range for a live process on any platform we run on.
const DEAD_PID = 2_147_483_646;

describe("acquireFileLock", () => {
  it("never hands the lock to two callers at once", async () => {
    const release = await acquireFileLock(lock, { waitMs: 10_000 });
    let secondTook = false;
    const second = acquireFileLock(lock, { waitMs: 10_000 }).then((r) => {
      secondTook = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 500));
    expect(secondTook).toBe(false);
    release();
    (await second)();
    expect(secondTook).toBe(true);
  });

  it("waits out a holder that has not written its stamp yet", async () => {
    // Exactly what the winner's file looks like between open and write.
    fs.writeFileSync(lock, "");
    const started = Date.now();
    const release = await acquireFileLock(lock, { waitMs: 10_000 });
    release();
    // Only reclaimed once the file aged past the mid-write grace — a steal
    // would have returned in single-digit milliseconds.
    expect(Date.now() - started).toBeGreaterThan(1_000);
  });

  it("still reclaims a holder that was killed without releasing", async () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, at: Date.now() }));
    const started = Date.now();
    const release = await acquireFileLock(lock, { waitMs: 10_000 });
    release();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("never takes a lock whose holder it could not probe", async () => {
    const stamp = JSON.stringify({ pid: process.pid, at: Date.now() });
    fs.writeFileSync(lock, stamp);
    const kill = spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("probe failed"), { code: "EIO" });
    });
    try {
      await expect(acquireFileLock(lock, { waitMs: 200 })).rejects.toThrow("probe failed");
    } finally {
      kill.mockRestore();
    }
    expect(fs.readFileSync(lock, "utf-8")).toBe(stamp);
  });

  it("still reclaims a lock whose holder outlived staleMs", async () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 10_000 }));
    const release = await acquireFileLock(lock, { waitMs: 10_000, staleMs: 1_000 });
    release();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("gives up with a message naming the holder and the file", async () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await expect(
      acquireFileLock(lock, { waitMs: 200, staleMs: 60_000, describe: "cast browser start" }),
    ).rejects.toThrow(/cast browser start.*has held .*x\.lock/s);
  });
});

describe("withFileLockSync", () => {
  it("runs the section and releases", () => {
    expect(withFileLockSync(lock, () => fs.existsSync(lock))).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("reclaims a holder that was killed without releasing", () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, at: Date.now() }));
    expect(withFileLockSync(lock, () => 7)).toBe(7);
    expect(fs.existsSync(lock)).toBe(false);
  });

  // The age bound is the documented rule for both variants: it is what frees a
  // lock whose dead holder's pid has been reused by an unrelated process.
  it("reclaims a lock whose holder outlived staleMs", () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 10_000 }));
    expect(withFileLockSync(lock, () => 7, { staleMs: 1_000 })).toBe(7);
  });

  it("names a live holder's pid when it gives up", () => {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    expect(() => withFileLockSync(lock, () => 7, { waitMs: 50 })).toThrow(new RegExp(`pid ${process.pid}\\) has held .*x\\.lock`));
  });

  it("does not call a half-written lock 'pid young' when it gives up", () => {
    fs.writeFileSync(lock, ""); // the winner's file between open and write
    let message = "";
    try {
      withFileLockSync(lock, () => 7, { waitMs: 50 });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("holder stamp is not written yet");
    expect(message).not.toContain("young");
    expect(fs.existsSync(lock)).toBe(true); // waited for it, did not steal it
  });
});

// A lock released between a waiter's failed create and its look is free. Read
// as stale, it sent the waiter into a reclaim whose rename could move a
// newcomer's live lock aside and link it back after that newcomer had
// released, leaving a lock nobody removes; every waiter then timed out behind
// a live pid (real.test.ts's 8-writer claim test, red twice in CI at 10.2s).
describe("a lock released while the waiter looks", () => {
  // The first create on the path fails on a live holder's lock, which is then
  // released before the waiter reads it. Records every reclaim claim taken.
  function releaseAfterFirstCreate(): { claims: string[]; restore: () => void } {
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const realOpen = fs.openSync;
    const claims: string[] = [];
    let first = true;
    const spy = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file).endsWith(".break")) claims.push(String(file));
      if (String(file) === lock && first) {
        first = false;
        try {
          return (realOpen as (...a: unknown[]) => number)(file, ...rest);
        } finally {
          fs.unlinkSync(lock);
        }
      }
      return (realOpen as (...a: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    return { claims, restore: () => spy.mockRestore() };
  }

  it("withFileLockSync takes it at once and starts no reclaim", () => {
    const { claims, restore } = releaseAfterFirstCreate();
    try {
      expect(withFileLockSync(lock, () => 7, { waitMs: 0 })).toBe(7);
      expect(claims).toEqual([]);
    } finally {
      restore();
    }
  });

  it("acquireFileLock takes it at once and starts no reclaim", async () => {
    const { claims, restore } = releaseAfterFirstCreate();
    try {
      (await acquireFileLock(lock, { waitMs: 0 }))();
      expect(claims).toEqual([]);
    } finally {
      restore();
    }
  });
});

// A holder that lost its lock to the staleness bound is still running, and its
// release used to unlink whatever sat at the path: the lock of the process that
// took over.
describe("release after losing the lock", () => {
  const successor = JSON.stringify({ pid: process.pid, at: Date.now(), token: "successor" });

  it("acquireFileLock's release leaves a successor's lock alone", async () => {
    const release = await acquireFileLock(lock);
    fs.writeFileSync(lock, successor);
    release();
    expect(fs.readFileSync(lock, "utf-8")).toBe(successor);
  });

  it("withFileLockSync's release leaves a successor's lock alone", () => {
    withFileLockSync(lock, () => fs.writeFileSync(lock, successor));
    expect(fs.readFileSync(lock, "utf-8")).toBe(successor);
  });
});

describe("reclaiming an abandoned lock", () => {
  const corpse = () => JSON.stringify({ pid: DEAD_PID, at: Date.now() });
  const leftovers = () => fs.readdirSync(dir).filter((f) => f !== "x.lock");

  it("leaves the reclaim to a waiter that is already doing it", async () => {
    fs.writeFileSync(lock, corpse());
    // Another live waiter is between its judgement and its removal.
    fs.writeFileSync(`${lock}.break`, JSON.stringify({ pid: process.pid, at: Date.now(), token: "other" }));
    await expect(acquireFileLock(lock, { waitMs: 100 })).rejects.toThrow(/could not be reclaimed/);
    expect(() => withFileLockSync(lock, () => 7, { waitMs: 50 })).toThrow(/could not be reclaimed/);
    expect(JSON.parse(fs.readFileSync(lock, "utf-8")).pid).toBe(DEAD_PID);
    expect(fs.existsSync(`${lock}.break`)).toBe(true);
  });

  it("clears the claim of a waiter that died mid-reclaim", async () => {
    fs.writeFileSync(lock, corpse());
    fs.writeFileSync(`${lock}.break`, JSON.stringify({ pid: DEAD_PID, at: Date.now(), token: "dead" }));
    const release = await acquireFileLock(lock, { waitMs: 5_000 });
    expect(leftovers()).toEqual([]);
    release();
    fs.writeFileSync(lock, corpse());
    fs.writeFileSync(`${lock}.break`, JSON.stringify({ pid: DEAD_PID, at: Date.now(), token: "dead" }));
    expect(withFileLockSync(lock, () => leftovers(), { waitMs: 5_000 })).toEqual([]);
  });

  // The race this pins: two waiters both judge the same lock abandoned; the
  // first removes it and creates its own, then the second removes "the stale
  // lock", which is now the first one's live lock, and both hold it. Every
  // holder here leaves a corpse instead of releasing, so every acquisition by
  // every process is a reclaim raced by all the others.
  const worker = (mode: "async" | "sync") => `
    import * as fs from "node:fs";
    import { acquireFileLock, withFileLockSync } from ${JSON.stringify(path.join(import.meta.dir, "lockFile.ts"))};
    const [lock, rounds] = [process.argv[2], Number(process.argv[3])];
    const marker = lock + ".held";
    const nap = new Int32Array(new SharedArrayBuffer(4));
    const section = () => {
      try {
        fs.closeSync(fs.openSync(marker, "wx"));
      } catch {
        fs.appendFileSync(lock + ".violations", process.pid + "\\n");
        return;
      }
      Atomics.wait(nap, 0, 0, 2);
      fs.unlinkSync(marker);
      // Die holding it, as far as anyone else can tell.
      fs.writeFileSync(lock, JSON.stringify({ pid: ${DEAD_PID}, at: Date.now() }));
    };
    for (let i = 0; i < rounds; i++) {
      if (${JSON.stringify(mode)} === "sync") withFileLockSync(lock, section, { waitMs: 60_000 });
      else { await acquireFileLock(lock, { waitMs: 60_000 }); section(); }
    }
  `;

  for (const mode of ["async", "sync"] as const) {
    it(`gives a corpse to one waiter at a time (${mode}, 6 processes)`, async () => {
      const script = path.join(dir, "worker.ts");
      fs.writeFileSync(script, worker(mode));
      fs.writeFileSync(lock, corpse());
      const exits = await Promise.all(
        Array.from({ length: 6 }, () =>
          new Promise<string>((resolve) => {
            const child = spawn(process.execPath, [script, lock, "40"], { stdio: ["ignore", "ignore", "pipe"] });
            let stderr = "";
            child.stderr.on("data", (d) => (stderr += d));
            child.on("close", (code) => resolve(code === 0 ? "ok" : `exit ${code}: ${stderr}`));
          }),
        ),
      );
      expect(exits).toEqual(Array(6).fill("ok"));
      expect(fs.existsSync(`${lock}.violations`)).toBe(false);
    }, 120_000);
  }
});

// A deploy's typecheck ended on "was left by a holder that is gone and could not be reclaimed" about a lock that had
// only been released (ct-116828): the message sent people looking for a stuck file that was not there.
describe("what a wait that failed says", () => {
  const held = (at = Date.now()) => JSON.stringify({ pid: process.pid, at });
  /** Every create of the lock runs `onCreate` with its number in place of the real one. */
  const creates = (onCreate: (n: number) => void) => {
    const realOpen = fs.openSync as (...a: unknown[]) => number;
    let n = 0;
    return spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file) === lock) onCreate(++n);
      return realOpen(file, ...rest);
    }) as typeof fs.openSync);
  };
  const refuse = (code: string) => { throw Object.assign(new Error(`${code}: refused`), { code }); };
  const failure = async (waitMs: number) => (await acquireFileLock(lock, { waitMs }).then(() => null, (e) => e)) as LockWaitError;

  it("takes a lock that is free at the deadline, however often it was found free before", async () => {
    // Free, then held past the deadline, then free again as the waiter looks for the last time.
    const spy = creates((n) => {
      if (n === 1 || n === 3) { fs.rmSync(lock, { force: true }); refuse("EEXIST"); }
      if (n === 2) fs.writeFileSync(lock, held());
    });
    try {
      (await acquireFileLock(lock, { waitMs: 200 }))();
    } finally {
      spy.mockRestore();
    }
  });

  it("free, but others took it first every time", async () => {
    const spy = creates(() => refuse("EEXIST"));
    try {
      const err = await failure(100);
      expect(err.message).toMatch(/x\.lock is free now, but other processes took it first each time/);
      expect(err.message).not.toMatch(/holder that is gone|remove/);
      expect(err.state).toBe("gone");
    } finally {
      spy.mockRestore();
    }
  });

  it("held: how long this holder has had it, apart from how long the waiter waited", async () => {
    fs.writeFileSync(lock, held(Date.now() - 20_000));
    const err = await failure(50);
    const [, heldS, waitedS] = new RegExp(`pid ${process.pid}\\) has held .*x\\.lock for (\\d+)s; gave up after waiting (\\d+)s`).exec(err.message)!;
    // The holder had it 20 s before the wait began, however long a loaded machine made the wait (each is rounded).
    expect(Number(heldS)).toBeGreaterThanOrEqual(20);
    expect(Number(heldS) - Number(waitedS)).toBeGreaterThanOrEqual(19);
    expect(err.state).toBe("held");
  });

  it.skipIf(process.getuid?.() === 0)("a directory that cannot be written ends the wait in seconds, a dead holder's lock in it included", async () => {
    for (const left of [null, JSON.stringify({ pid: DEAD_PID, at: Date.now() })]) {
      if (left) fs.writeFileSync(lock, left);
      fs.chmodSync(dir, 0o555);
      const began = Date.now();
      try {
        const err = await failure(30_000);
        expect(err.message).toMatch(/x\.lock cannot be created: EACCES/);
        expect(err.state).toBe("refused");
        expect(() => withFileLockSync(lock, () => 7, { waitMs: 30_000 })).toThrow(/cannot be created: EACCES/);
        expect(Date.now() - began).toBeLessThan(15_000);
      } finally {
        fs.chmodSync(dir, 0o755);
      }
    }
  }, 60_000);
});

describe("tryFileLockSync", () => {
  const holder = () => JSON.parse(fs.readFileSync(lock, "utf-8")).pid;

  it("takes a free or abandoned lock, and gives up at once on a held one", () => {
    const first = tryFileLockSync(lock, { staleMs: 60_000 })!;
    expect(holder()).toBe(process.pid);
    expect(tryFileLockSync(lock, { staleMs: 60_000 })).toBeNull();
    first.release();
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: DEAD_PID, at: Date.now() }));
    expect(tryFileLockSync(lock, { staleMs: 60_000 })).not.toBeNull();
  });

  it("hands the lock to a child, whose exit frees it", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const taken = tryFileLockSync(lock, { staleMs: 60_000 })!;
    taken.handTo(child.pid!);
    taken.release(); // no longer ours: changes nothing
    expect(holder()).toBe(child.pid);
    expect(tryFileLockSync(lock, { staleMs: 60_000 })).toBeNull();
    const exited = new Promise((r) => child.on("exit", r));
    child.kill();
    await exited;
    expect(tryFileLockSync(lock, { staleMs: 60_000 })).not.toBeNull();
    expect(fs.readdirSync(dir)).toEqual(["x.lock"]);
  });

  it("frees the lock when the hand-over cannot be written", () => {
    const taken = tryFileLockSync(lock, { staleMs: 60_000 })!;
    const spy = spyOn(fs, "writeFileSync").mockImplementation(() => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); });
    try {
      taken.handTo(4242);
    } finally {
      spy.mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(tryFileLockSync(lock, { staleMs: 60_000 })).not.toBeNull();
  });

  it("gives an abandoned lock to exactly one of several processes", async () => {
    const rounds = 20;
    for (let r = 0; r < rounds; r++) fs.writeFileSync(path.join(dir, `r${r}.lock`), JSON.stringify({ pid: DEAD_PID, at: Date.now() }));
    const script = path.join(dir, "racer.ts");
    fs.writeFileSync(script, `
      import * as fs from "fs";
      import { tryFileLockSync } from ${JSON.stringify(path.resolve(import.meta.dir, "lockFile.ts"))};
      const dir = ${JSON.stringify(dir)};
      fs.writeFileSync(dir + "/ready-" + process.pid, "");
      while (!fs.existsSync(dir + "/go")) await Bun.sleep(1);
      const start = Number(fs.readFileSync(dir + "/go", "utf-8"));
      const won = [];
      for (let r = 0; r < ${rounds}; r++) {
        while (Date.now() < start + r * 20) {}
        if (tryFileLockSync(dir + "/r" + r + ".lock", { staleMs: 60_000 })) won.push(r);
      }
      console.log(JSON.stringify(won));
      while (!fs.existsSync(dir + "/done")) await Bun.sleep(5); // a winner that exited would leave its lock free again
    `);
    const racers = Array.from({ length: 6 }, () => Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" }));
    try {
      while (fs.readdirSync(dir).filter((n) => n.startsWith("ready-")).length < racers.length) await Bun.sleep(10);
      fs.writeFileSync(path.join(dir, "go.tmp"), String(Date.now() + 100));
      fs.renameSync(path.join(dir, "go.tmp"), path.join(dir, "go"));
      const won = (await Promise.all(racers.map(async (p) => {
        const { value } = await p.stdout.getReader().read();
        return JSON.parse(new TextDecoder().decode(value)) as number[];
      }))).flat().sort((a, b) => a - b);
      expect(won).toEqual(Array.from({ length: rounds }, (_, r) => r));
    } finally {
      fs.writeFileSync(path.join(dir, "done"), "");
      await Promise.all(racers.map((p) => p.exited));
    }
  }, 60_000);
});
