import { describe, expect, test } from "bun:test";
import { LeaseLineWait, holdRepoLease, leaseAccessRefused, leaseRouteMissing } from "./repoLease";

// The client side of the repository's lease: a holder that lost it (the server
// says another holds it, or it has not renewed for half the lease) knows, and
// asks the server outright before anything that must happen under it.

function server(answers: Array<Record<string, unknown> | Error>) {
  const ops: string[] = [];
  const post = async (_path: string, body: Record<string, unknown>) => {
    ops.push(String(body.op));
    if (body.op === "release") return { released: true };
    const next = answers.shift() ?? { held: true };
    if (next instanceof Error) throw next;
    return next;
  };
  return { ops, post };
}

describe("holdRepoLease", () => {
  test("assertHeld asks the server and is false once another holder has it; retake takes it back when free", async () => {
    const s = server([{ held: true }, { held: true }, { held: false, holder: "merge B" }, { held: true }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9 });
    expect(await lease.assertHeld()).toBe(true);
    expect(await lease.assertHeld()).toBe(false);
    // Lost stays lost without asking again, until a take succeeds.
    expect(await lease.assertHeld()).toBe(false);
    expect(await lease.retake()).toBe(true);
    expect(await lease.assertHeld()).toBe(true);
    await lease.release();
    expect(s.ops).toEqual(["take", "renew", "renew", "take", "renew", "release"]);
  });

  test("a busy backend's load refusal asks again rather than ending the wait; a refusal of the lease itself ends it", async () => {
    const lines: string[] = [];
    const s = server([new Error("Convex error: ExpiredInQueue"), { held: true }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: (l) => lines.push(l), pollMs: 1, renewMs: 1e9 });
    expect(s.ops).toEqual(["take", "take"]);
    expect(lines.some((l) => l.includes("ExpiredInQueue") && l.includes("asking again"))).toBe(true);
    await lease.release();
    const refused = server([new Error("Run r cannot lease o/r: neither its workspace nor any of your teams works on it.")]);
    expect(await holdRepoLease(refused.post, { repository: "o/r", holder: "merge B", log: () => {}, pollMs: 1 }).then(() => null, (e) => e)).toBeInstanceOf(Error);
    expect(refused.ops).toEqual(["take"]);
  });

  test("a background renewal answered by another holder marks it lost", async () => {
    const s = server([{ held: true }, { held: false, holder: "merge B" }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 20 });
    await new Promise((r) => setTimeout(r, 80));
    expect(await lease.assertHeld()).toBe(false);
    await lease.release();
  });

  test("a wait past waitMs with keepPlace throws LeaseLineWait keeping its place, and a take with its token asks as the same waiter", async () => {
    const tokens: string[] = [];
    const ops: string[] = [];
    let clock = 0;
    const post = async (_p: string, body: Record<string, unknown>) => {
      ops.push(String(body.op));
      tokens.push(String(body.token));
      clock += 1000;
      return ops.length < 4 ? { held: false, holder: "merge A", since: 0, position: 3 } : { held: true };
    };
    const err = await holdRepoLease(post, { repository: "o/r", holder: "merge B", log: () => {}, pollMs: 1, waitMs: 2000, keepPlace: true, now: () => clock }).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(LeaseLineWait);
    expect(err.place).toBe("3rd in line behind merge A");
    // Never released: the place stays for the next ask with the same token.
    expect(ops).toEqual(["take", "take"]);
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "merge B", token: err.token, log: () => {}, pollMs: 1, now: () => clock });
    expect(new Set(tokens)).toEqual(new Set([err.token]));
    // The station's end and a signal both release it: one release goes out.
    await Promise.all([lease.release(), lease.release()]);
    expect(ops.filter((o) => o === "release")).toEqual(["release"]);
  });

  test("onLost hears a lease lost under its holder: a renewal answered by another, or none succeeding for half the lease", async () => {
    let lostTold = 0;
    const s = server([{ held: true }, { held: false, holder: "merge B" }, { held: false, holder: "merge B" }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 10, onLost: () => lostTold++ });
    await new Promise((r) => setTimeout(r, 60));
    expect(lostTold).toBe(1);
    await lease.release();
    let clock = 0;
    let staleTold = 0;
    const down = server([{ held: true }, ...Array.from({ length: 50 }, () => new Error("fetch failed"))]);
    const stale = await holdRepoLease(down.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 5, staleMs: 100, now: () => clock, onLost: () => staleTold++ });
    clock = 101;
    await new Promise((r) => setTimeout(r, 40));
    expect(staleTold).toBe(1);
    await stale.release();
  });

  test("a holder that has not renewed for half the lease (a sleeping laptop) counts it lost without asking", async () => {
    let clock = 0;
    const s = server([{ held: true }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9, staleMs: 1000, now: () => clock });
    clock = 1001;
    expect(await lease.assertHeld()).toBe(false);
    expect(s.ops).toEqual(["take"]);
    await lease.release();
  });

  test("a post that fails on the way while another holds it keeps waiting; a missing route or a refusal ends the wait", async () => {
    const s = server([{ held: false, holder: "merge B", since: 0 }, new Error("fetch failed"), { held: false, holder: "merge B", since: 0 }, { held: true }]);
    const lines: string[] = [];
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: (l) => lines.push(l), pollMs: 1, renewMs: 1e9, now: () => 0 });
    // Held only once the server said so: the failed post neither proceeded nor gave up.
    expect(s.ops).toEqual(["take", "take", "take", "take"]);
    expect(lines.some((l) => l.startsWith("could not ask for the lease on o/r (fetch failed)"))).toBe(true);
    await lease.release();
    const missing = new Error("this codecast server has no /cli/repo-lease route — it needs a newer deployment.");
    const old = server([missing]);
    const err = await holdRepoLease(old.post, { repository: "o/r", holder: "x", log: () => {}, pollMs: 1 }).then(() => null, (e: Error) => e);
    expect(leaseRouteMissing(err)).toBe(true);
    const refused = server([new Error("Run r1 cannot lease o/r: neither its workspace nor any of your teams works on it.")]);
    await expect(holdRepoLease(refused.post, { repository: "o/r", holder: "x", log: () => {}, pollMs: 1 })).rejects.toThrow("cannot lease o/r");
    expect(refused.ops).toEqual(["take"]);
  });

  test("an access refusal is told apart by the server's own words, for this repository only", () => {
    // Both refusals convex repoLeases.ts leaseWorkspace throws, word for word (pinned in repoLeases.test.ts).
    expect(leaseAccessRefused(new Error("Run r1 cannot lease o/r: neither its workspace nor any of your teams works on it."), "o/r")).toBe(true);
    expect(leaseAccessRefused(new Error("Team t1 cannot lease o/r: it does not work on it."), "o/r")).toBe(true);
    expect(leaseAccessRefused(new Error("Run r1 cannot lease o/r2: neither its workspace nor any of your teams works on it."), "o/r")).toBe(false);
    expect(leaseAccessRefused(new Error("No run r1 you can lease a repository for."), "o/r")).toBe(false);
    expect(leaseAccessRefused(new Error("this codecast server has no /cli/repo-lease route — it needs a newer deployment."), "o/r")).toBe(false);
  });

  // ct-111614: a Land's convex deploy sat 48 minutes as a bash doing nothing while its station renewed the lease.
  test("a holder whose step shows no progress for stallMs gives the lease up and says why; one that progresses keeps it", async () => {
    const bodies: any[] = [];
    const post = async (_p: string, body: Record<string, unknown>) => { bodies.push(body); return body.op === "release" ? { released: true } : { held: true }; };
    let idle = { idleMs: 0, doing: "" };
    let sampled = 0;
    const progress = { sample: async () => { sampled++; }, idle: () => idle };
    const why: string[] = [];
    let lost = 0;
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 10, stallMs: 1000, progress, onLost: () => lost++, onStalled: (w) => why.push(w) });
    idle = { idleMs: 400, doing: "convex" };
    await new Promise((r) => setTimeout(r, 60));
    expect(why).toEqual([]);
    expect(await lease.assertHeld()).toBe(true);
    // Each renewal sampled the step first and told the server how long it has been idle.
    expect(sampled).toBeGreaterThan(0);
    expect(bodies.filter((b) => b.op === "renew").every((b) => b.idle_ms === 400 && b.doing === "convex")).toBe(true);
    idle = { idleMs: 1000, doing: "convex" };
    await new Promise((r) => setTimeout(r, 60));
    expect(why).toEqual(["convex showed no progress (no output, no CPU, no process started or ended) for 0m"]);
    expect(lost).toBe(1);
    // Given up at once: a release went out, and no renewal after it.
    const at = bodies.findIndex((b) => b.op === "release");
    expect(at).toBeGreaterThan(0);
    expect(bodies.slice(at + 1).filter((b) => b.op === "renew")).toEqual([]);
    expect(await lease.assertHeld()).toBe(false);
    await lease.release();
  });

  test("the server's word that the holder stalled ends the hold the same way", async () => {
    const s = server([{ held: true }, { held: false, holder: "nobody", stalled: "convex showed no progress for 10m" }]);
    const why: string[] = [];
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 10, progress: { sample: async () => {}, idle: () => ({ idleMs: 5, doing: "convex" }) }, onStalled: (w) => why.push(w) });
    await new Promise((r) => setTimeout(r, 60));
    expect(why).toEqual(["convex showed no progress for 10m"]);
    expect(await lease.assertHeld()).toBe(false);
    await lease.release();
  });

  test("a load refusal while waiting (ExpiredInQueue, a rate limit) is asked again, never ends the wait", async () => {
    const s = server([
      new Error('{"code":"ExpiredInQueue","message":"Too many concurrent requests in a short period of time."}'),
      new Error("API error (429): rate limit exceeded"),
      { held: false, holder: "landing A", since: 0, position: 2 },
      { held: true },
    ]);
    const lines: string[] = [];
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "landing B", log: (l) => lines.push(l), pollMs: 1, renewMs: 1e9 });
    expect(s.ops).toEqual(["take", "take", "take", "take"]);
    expect(lines.some((l) => l.includes("asking again"))).toBe(true);
    await lease.release();
  });

  test("asks that fail for load back off, each wait longer than the last", async () => {
    const busy = () => new Error("API error (429): Too many concurrent requests");
    const s = server([busy(), busy(), busy(), { held: true }]);
    const started = Date.now();
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "landing B", log: () => {}, pollMs: 20, renewMs: 1e9 });
    // 20 + 40 + 80 ms, not three 20 ms pauses.
    expect(Date.now() - started).toBeGreaterThanOrEqual(135);
    expect(s.ops).toEqual(["take", "take", "take", "take"]);
    await lease.release();
  });
});
