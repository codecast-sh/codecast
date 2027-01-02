import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { LeaseLineWait, holdRepoLease, leaseAccessRefused, leaseAnswered, leaseRouteMissing } from "./repoLease";
import { stepProgress } from "./stepProgress";
import type { ChildProcess } from "../proc";
import { apiError } from "../castApi";
import { pollUntil } from "../test-helpers/pollUntil";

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

  test("ct-115373: a holder frozen past the lease says so, and onLost names who holds it now and how long the server went unheard", async () => {
    // offload-2 ran out of memory 29 minutes into a convex deploy; the station's renewals stopped, the server gave the
    // lease to the next landing, and the station ended on "the lease was lost" with no reason.
    let clock = 0;
    const lines: string[] = [];
    const told: string[] = [];
    let froze = false;
    const post = async (_p: string, body: Record<string, unknown>) => {
      if (body.op === "release") return { released: false };
      if (body.op === "take") return { held: true, expires_at: clock + 600_000 };
      return froze ? { held: false, holder: "the landing of 11370a36b7 on MacBook-Pro-182.local", since: clock, expires_at: clock + 600_000 } : { held: true, expires_at: clock + 600_000 };
    };
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: (l) => lines.push(l), renewMs: 20, now: () => clock, onLost: (why) => told.push(why) });
    clock += 20;
    await new Promise((r) => setTimeout(r, 30));
    // The process stops for twelve minutes: its renewal timer fires once, that late.
    froze = true;
    clock += 12 * 60_000;
    await new Promise((r) => setTimeout(r, 60));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("the landing of 11370a36b7 on MacBook-Pro-182.local holds it");
    expect(told[0]).toMatch(/the server last answered a renewal 12m ago/);
    expect(told[0]).toMatch(/this machine ran none of its renewals for 12m \(asleep or frozen/);
    expect(lines.some((l) => l.startsWith("this machine ran no renewal of the lease on o/r for 12m"))).toBe(true);
    await lease.release();
  });

  test("a renewal the server does not answer is said when it happens, once per fault, and its recovery too", async () => {
    let clock = 0;
    const lines: string[] = [];
    const s = server([{ held: true }, new Error("fetch failed"), new Error("fetch failed"), { held: true }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "landing A", log: (l) => lines.push(l), renewMs: 10, now: () => clock });
    await new Promise((r) => setTimeout(r, 60));
    expect(lines.filter((l) => l.startsWith("could not renew the lease on o/r (fetch failed)"))).toHaveLength(1);
    expect(lines).toContain("renewed the lease on o/r again");
    await lease.release();
  });

  // ct-119876: approved and green, its Land stood still for nine minutes and was sent back on the age of the last answer
  // alone, before its late timer could run, while the server still held the lease for it.
  test("a holder that stood still past half the lease asks the server, whose word decides", async () => {
    const MIN = 60_000;
    const cases: Array<{ answer: Record<string, unknown> | Error; held: boolean; why: RegExp | null }> = [
      { answer: { held: true }, held: true, why: null },
      { answer: { held: false, holder: "landing B" }, held: false, why: /^landing B holds it; the server last answered a renewal 9m ago, at 00:00:00 UTC, and this machine ran none of its renewals for 9m \(asleep or frozen\)/ },
      { answer: new Error("fetch failed"), held: false, why: /^no renewal has been answered: the server last answered a renewal 9m ago, at 00:00:00 UTC, and this machine ran none of its renewals for 9m \(asleep or frozen\) \(last fault: fetch failed, at 00:09:00 UTC\)$/ },
    ];
    for (const c of cases) {
      let clock = 0;
      const lines: string[] = [];
      const told: string[] = [];
      const s = server([{ held: true }, c.answer]);
      // The real timer never fires in this test: the check runs first, as it did there.
      const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "landing A", log: (l) => lines.push(l), renewMs: MIN, now: () => clock, onLost: (why) => told.push(why), sleep: async () => {} });
      clock = 9 * MIN;
      expect(await lease.assertHeld()).toBe(c.held);
      expect(s.ops).toEqual(["take", "renew"]);
      expect(lines.filter((l) => l.startsWith("this machine ran no renewal of the lease on o/r for 9m until 00:09:00 UTC"))).toHaveLength(1);
      expect(told).toHaveLength(c.why ? 1 : 0);
      if (c.why) expect(told[0]).toMatch(c.why);
      await lease.release();
    }
  });

  test("a yes read long after it was asked for is not believed: the holder asks again and hears that another has the lease", async () => {
    for (const first of [{ held: true }, new Error("The operation timed out")]) {
      let clock = 0;
      const ops: string[] = [];
      const told: string[] = [];
      // The process stands still for twelve minutes with its renewal on the way; the lease goes to the next in line.
      const post = async (_p: string, body: Record<string, unknown>) => {
        ops.push(String(body.op));
        if (body.op !== "renew") return { held: true };
        if (ops.filter((o) => o === "renew").length > 1) return { held: false, holder: "landing B" };
        clock += 12 * 60_000;
        if (first instanceof Error) throw first;
        return first;
      };
      const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 1e9, now: () => clock, onLost: (why) => told.push(why), sleep: async () => {} });
      expect(await lease.assertHeld()).toBe(false);
      expect(ops).toEqual(["take", "renew", "renew"]);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/^landing B holds it; .*ran none of its renewals for 12m/);
      await lease.release();
    }
  });

  test("a renewal that hangs is a fault once its limit passes, said with its time, and the next one runs", async () => {
    const lines: string[] = [];
    let renews = 0;
    let hangs = 1;
    const post = (_p: string, body: Record<string, unknown>): Promise<any> => {
      if (body.op !== "renew") return Promise.resolve({ held: true });
      return ++renews <= hangs ? new Promise(() => {}) : Promise.resolve({ held: true });
    };
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: (l) => lines.push(l), renewMs: 30, renewLimitMs: 10, sleep: async () => {} });
    await pollUntil(() => lines.includes("renewed the lease on o/r again"), "the renewal after the hung one");
    expect(lines.filter((l) => /^could not renew the lease on o\/r \(no answer within 0s\) at \d\d:\d\d:\d\d UTC; the server last answered a renewal/.test(l))).toHaveLength(1);
    // A check that meets a hung renewal asks again too.
    hangs = renews + 1;
    expect(await lease.assertHeld()).toBe(true);
    await lease.release();
  });

  // A step that prints nothing, as stepProgress watches it.
  const silentStep = () => Object.assign(new EventEmitter(), { pid: 4242, exitCode: null, signalCode: null }) as unknown as ChildProcess;

  test("looks at a silent step that hang or fail past the stall limit never hold the renewal up nor stop the step", async () => {
    const looks: Array<() => Promise<string>> = [() => new Promise(() => {}), () => Promise.reject(new Error("ps failed")), () => Promise.resolve("")];
    for (const signature of looks) {
      let clock = 0;
      const lines: string[] = [];
      const stalls: string[] = [];
      const idles: unknown[] = [];
      const post = async (_p: string, body: Record<string, unknown>) => {
        if (body.op === "renew") { idles.push(body.idle_ms); clock += 4 * 60_000; }
        return { held: true };
      };
      const progress = stepProgress({ now: () => clock, signature, lookLimitMs: 10 });
      progress.watch(silentStep(), "convex");
      const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: (l) => lines.push(l), renewMs: 30, renewLimitMs: 1e9, staleMs: 1e9, progress, now: () => clock, onStalled: async (why) => { stalls.push(why); return true; } });
      // Five renewals are twenty minutes on this clock, twice the stall limit.
      await pollUntil(() => idles.length >= 5, "five renewals past the looks");
      expect(stalls).toEqual([]);
      // The server judges the idle time too, and keeps the last one it was given: each renewal says none.
      expect(idles.every((ms) => ms === 0)).toBe(true);
      // Said once, however many looks fail the same way.
      expect(lines.filter((l) => l.startsWith("could not see whether the running step is moving ("))).toHaveLength(signature === looks[2] ? 0 : 1);
      await lease.release();
    }
  });

  test("a machine that stands still during a look at a silent step asks the server and stops nothing", async () => {
    let clock = 0;
    let looks = 0;
    const stalls: string[] = [];
    const idles: unknown[] = [];
    const post = async (_p: string, body: Record<string, unknown>) => {
      if (body.op === "renew") idles.push(body.idle_ms);
      return { held: true };
    };
    // The same processes with the same CPU each time; twelve minutes pass while the second look is on its way.
    const progress = stepProgress({ now: () => clock, signature: async () => { if (++looks === 2) clock += 12 * 60_000; return "4242:0:00.01"; } });
    progress.watch(silentStep(), "convex");
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 20, progress, now: () => clock, onStalled: async (why) => { stalls.push(why); return true; } });
    await pollUntil(() => idles.length >= 3, "the renewals after the standstill");
    expect(stalls).toEqual([]);
    expect(idles.every((ms) => ms === 0)).toBe(true);
    expect(await lease.assertHeld()).toBe(true);
    // The same silence between looks that were read is a stall still.
    clock += 11 * 60_000;
    await pollUntil(() => stalls.length > 0, "the stall of a step seen to do nothing");
    expect(stalls[0]).toMatch(/^convex showed no progress .* for 11m$/);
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

  // Convex's two load refusals as a CLI route relays them: lib/cliErrorStatus.ts answers a throw as a 500 carrying
  // only its message. The first ended ct-111127's wait 28th in line (Dec 15), and its run stopped with CI green.
  const QUEUE_EXPIRED = "Too many concurrent requests in a short period of time. Spread out your requests out over time or throttle them to avoid errors.";
  const AT_CAP = "Too many concurrent requests. Your backend is limited to 64 concurrent mutations.";

  test("a take Convex refuses for its load keeps its place: the same token asks again, backing off to a third of the server's waiter grace", async () => {
    const tokens: string[] = [];
    const ops: string[] = [];
    const slept: number[] = [];
    const lines: string[] = [];
    const answers: Array<Record<string, unknown> | Error> = [
      { held: false, holder: "the landing of ct-110930", since: 0, position: 28 },
      new Error(QUEUE_EXPIRED), new Error(AT_CAP), new Error(QUEUE_EXPIRED), new Error(QUEUE_EXPIRED),
      { held: false, holder: "the landing of ct-110930", since: 0, position: 27 },
      new Error(QUEUE_EXPIRED),
      { held: true },
    ];
    const post = async (_p: string, body: Record<string, unknown>) => {
      ops.push(String(body.op));
      tokens.push(String(body.token));
      if (body.op === "release") return { released: true };
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "the landing of ct-111127", log: (l) => lines.push(l), pollMs: 5000, renewMs: 1e9, now: () => 0, sleep: async (ms) => { slept.push(ms); } });
    // Never left the line: every ask is a take with the one token, and nothing was released before the lease came.
    expect(ops).toEqual(Array(8).fill("take"));
    expect(new Set(tokens).size).toBe(1);
    // 28th in line it asks every 20s (ct-114283); refused, it waits 5, 10, then 20s and no longer, so three asks fall inside the
    // minute the server keeps a quiet waiter's place (convex repoLeases.ts WAITER_STALE_MS). An answer starts it over.
    expect(slept).toEqual([20000, 5000, 10000, 20000, 20000, 20000, 5000]);
    expect(lines.filter((l) => l.startsWith("could not ask for the lease on o/r (Too many concurrent requests"))).toHaveLength(4);
    await lease.release();
    expect(ops.at(-1)).toBe("release");
  });

  test("only the two places nearest the lease ask every poll; further back asks every 20s, sparing prod's HTTP actions (ct-114283)", async () => {
    const slept: number[] = [];
    const answers: Array<Record<string, unknown>> = [
      { held: false, holder: "the landing of ct-1", since: 0, position: 5 },
      { held: false, holder: "the landing of ct-1", since: 0, position: 3 },
      { held: false, holder: "the landing of ct-1", since: 0, position: 2 },
      { held: false, holder: "the landing of ct-1", since: 0, position: 1 },
      { held: false, holder: "the landing of ct-1", since: 0 },
      { held: true },
    ];
    const post = async (_p: string, body: Record<string, unknown>) => (body.op === "release" ? { released: true } : answers.shift()!);
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "the landing of ct-2", log: () => {}, pollMs: 5000, renewMs: 1e9, now: () => 0, sleep: async (ms) => { slept.push(ms); } });
    expect(slept).toEqual([20000, 20000, 5000, 5000, 5000]);
    await lease.release();
  });

  test("a take whose isolate Convex could not clean keeps its place: the same token asks again until the lease comes", async () => {
    const tokens: string[] = [];
    const ops: string[] = [];
    const lines: string[] = [];
    // ct-111214's Merge round ended on this 15th in line (Dec 15): Convex's runtime failed before the function ran.
    const answers: Array<Record<string, unknown> | Error> = [
      { held: false, holder: "the landing of ct-111200", since: 0, position: 15 },
      new Error("Selected isolate was not clean"),
      { held: false, holder: "the landing of ct-111200", since: 0, position: 14 },
      { held: true },
    ];
    const post = async (_p: string, body: Record<string, unknown>) => {
      ops.push(String(body.op));
      tokens.push(String(body.token));
      if (body.op === "release") return { released: true };
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "the landing of ct-111214", log: (l) => lines.push(l), renewMs: 1e9, now: () => 0, sleep: async () => {} });
    expect(ops).toEqual(["take", "take", "take", "take"]);
    expect(new Set(tokens).size).toBe(1);
    expect(lines).toContain("could not ask for the lease on o/r (Selected isolate was not clean); asking again");
    expect(lines).toContain("waiting for the lease on o/r: 14th in line behind the landing of ct-111200 (0m)");
    await lease.release();
  });

  test("a holder's check through refused renewals asks again and holds; only another holder or half the lease without an answer loses it", async () => {
    let clock = 0;
    let lostTold = 0;
    const slept: number[] = [];
    const s = server([{ held: true }, new Error(QUEUE_EXPIRED), new Error("fetch failed"), { held: true }, ...Array.from({ length: 10 }, () => new Error(AT_CAP))]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9, staleMs: 60_000, now: () => clock, onLost: () => lostTold++, sleep: async (ms) => { slept.push(ms); clock += ms; } });
    // A refusal is the server's load, not another holder: the check waits it out and reads the answer.
    expect(await lease.assertHeld()).toBe(true);
    expect(slept).toEqual([5000, 10000]);
    expect(lostTold).toBe(0);
    // Refused until half the lease has passed since the last answer: lost, told once.
    slept.length = 0;
    expect(await lease.assertHeld()).toBe(false);
    expect(slept).toEqual([5000, 10000, 20000, 20000, 20000]);
    expect(lostTold).toBe(1);
    await lease.release();
    // Another holder's answer is final at once.
    const taken = server([{ held: true }, new Error(AT_CAP), { held: false, holder: "merge B" }]);
    const other = await holdRepoLease(taken.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9, sleep: async () => {} });
    expect(await other.assertHeld()).toBe(false);
    expect(taken.ops).toEqual(["take", "renew", "renew"]);
    await other.release();
  });

  test("an access refusal is told apart by the server's own words, for this repository only", () => {
    // Both refusals convex repoLeases.ts leaseWorkspace throws, word for word (pinned in repoLeases.test.ts).
    expect(leaseAccessRefused(new Error("Run r1 cannot lease o/r: neither its workspace nor any of your teams works on it."), "o/r")).toBe(true);
    expect(leaseAccessRefused(new Error("Team t1 cannot lease o/r: it does not work on it."), "o/r")).toBe(true);
    expect(leaseAccessRefused(new Error("Run r1 cannot lease o/r2: neither its workspace nor any of your teams works on it."), "o/r")).toBe(false);
    expect(leaseAccessRefused(new Error("No run r1 you can lease a repository for."), "o/r")).toBe(false);
    expect(leaseAccessRefused(new Error("this codecast server has no /cli/repo-lease route — it needs a newer deployment."), "o/r")).toBe(false);
  });

  // A fault the lease's code never saw, in words no list holds: Convex's rejected-before-execution for an unclean
  // isolate, as its backend says it since b352fab05 (Oct 2026; older backends said "Selected isolate was not clean").
  const UNLISTED = "Couldn't start running this function";

  test("only the lease's answer is final: its refusals, a missing route and a 4xx; any other fault, in any words, is asked again", () => {
    const refusals = [
      "Run r1 cannot lease o/r: neither its workspace nor any of your teams works on it.",
      "Team t1 cannot lease o/r: it does not work on it.",
      "No run workflow_runs_1 you can lease a repository for.",
      "None of your teams has o/r connected (GitHub App or a published checkout); pass --team <name|id>.",
      "More than one of your teams works on o/r; pass --team <name|id>.",
      "this codecast server has no /cli/repo-lease route — it needs a newer deployment.",
    ];
    // Relayed as convex lib/cliErrorStatus.ts relays a plain throw: a 500 carrying only the message.
    for (const text of refusals) expect([text, leaseAnswered(apiError(text, 500), "o/r")]).toEqual([text, true]);
    for (const status of [400, 401, 403, 404, 409]) expect([status, leaseAnswered(apiError("Unauthorized", status), "o/r")]).toEqual([status, true]);
    const faults: Array<[string, number | undefined]> = [
      [UNLISTED, 500], ["Selected isolate was not clean", 500], ["Internal error", 500], ["anything at all", 502],
      ["Too many requests", 429], ["Request timeout", 408], ["fetch failed", undefined], [UNLISTED, undefined],
      // Another repository's refusal is not this lease's answer.
      ["Run r1 cannot lease o/r2: neither its workspace nor any of your teams works on it.", 500],
      ["None of your teams has o/r2 connected (GitHub App or a published checkout); pass --team <name|id>.", 500],
    ];
    for (const [text, status] of faults) {
      const err = status === undefined ? new Error(text) : apiError(text, status);
      expect([text, status, leaseAnswered(err, "o/r")]).toEqual([text, status, false]);
    }
  });

  test("a holder's check and a retake ask again through a fault in unlisted words, and stop at once on a refusal", async () => {
    const slept: number[] = [];
    const sleep = async (ms: number) => { slept.push(ms); };
    const s = server([{ held: true }, apiError(UNLISTED, 500), apiError(UNLISTED, 500), { held: true }]);
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9, sleep });
    expect(await lease.assertHeld()).toBe(true);
    expect(s.ops).toEqual(["take", "renew", "renew", "renew"]);
    await lease.release();

    // A retake through two faults takes the lease back within its wait.
    let clock = 0;
    const back = server([{ held: true }, { held: false, holder: "merge B" }, apiError(UNLISTED, 500), apiError(UNLISTED, 500), { held: true }]);
    const again = await holdRepoLease(back.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9, now: () => clock, sleep: async (ms) => { clock += ms; } });
    expect(await again.assertHeld()).toBe(false);
    expect(await again.retake(60 * 60_000)).toBe(true);
    expect(back.ops).toEqual(["take", "renew", "take", "take", "take"]);
    await again.release();

    // A refusal or a 4xx ends a check and a retake at once, however long the retake may wait.
    for (const final of [apiError("No run run_1 you can lease a repository for.", 500), apiError("Unauthorized", 401)]) {
      const lost = server([{ held: true }, final, { held: false, holder: "merge B" }, final]);
      const held = await holdRepoLease(lost.post, { repository: "o/r", holder: "merge A", log: () => {}, renewMs: 1e9, now: () => clock, sleep: async (ms) => { clock += ms; } });
      expect(await held.assertHeld()).toBe(false);
      expect(await held.assertHeld()).toBe(false);
      const from = clock;
      expect(await held.retake(60 * 60_000)).toBe(false);
      expect(clock).toBe(from);
      expect(lost.ops).toEqual(["take", "renew", "renew", "take"]);
      await held.release();
    }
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
    const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 10, stallMs: 1000, progress, onLost: () => lost++, onStalled: (w) => { why.push(w); } });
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

  test("a stalled holder releases only once its step has stopped; one whose step will not stop keeps the lease to lapse", async () => {
    for (const stops of [true, false]) {
      const ops: string[] = [];
      const post = async (_p: string, body: Record<string, unknown>) => { ops.push(String(body.op)); return body.op === "release" ? { released: true } : { held: true }; };
      let finish!: (gone: boolean) => void;
      const lease = await holdRepoLease(post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 10, stallMs: 100,
        progress: { sample: async () => {}, idle: () => ({ idleMs: 100, doing: "convex" }) },
        onStalled: () => { ops.push("stopping"); return new Promise<boolean>((res) => { finish = res; }); } });
      await new Promise((r) => setTimeout(r, 60));
      // The step is being stopped: nothing is released yet, and no renewal keeps the lease alive meanwhile.
      expect(ops.slice(ops.indexOf("stopping"))).toEqual(["stopping"]);
      finish(stops);
      await new Promise((r) => setTimeout(r, 30));
      expect(ops.includes("release")).toBe(stops);
      expect(await lease.assertHeld()).toBe(false);
    }
  });

  test("the server's word that the holder stalled ends the hold the same way", async () => {
    const s = server([{ held: true }, { held: false, holder: "nobody", stalled: "convex showed no progress for 10m" }]);
    const why: string[] = [];
    const lease = await holdRepoLease(s.post, { repository: "o/r", holder: "landing A", log: () => {}, renewMs: 10, progress: { sample: async () => {}, idle: () => ({ idleMs: 5, doing: "convex" }) }, onStalled: (w) => { why.push(w); } });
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

  describe("park", () => {
    const hold = (answers: Array<Record<string, unknown> | Error>) => {
      const s = server([{ held: true }, ...answers]);
      return { s, held: holdRepoLease(s.post, { repository: "o/r", holder: "landing A", token: "tok", log: () => {}, pollMs: 1, sleep: async () => {}, renewMs: 1e9 }) };
    };

    test("parks the held turn and says until when, and a release after it asks nothing more", async () => {
      const { s, held } = hold([{ parked: true, until: 99 }]);
      const lease = await held;
      expect(await lease.park()).toEqual({ token: "tok", until: 99 });
      await lease.release();
      expect(await lease.park()).toEqual({ token: "tok", until: 99 });
      expect(s.ops).toEqual(["take", "park"]);
    });

    test("a park the server answers is asked again through a fault, in any words", async () => {
      const { s, held } = hold([new Error("fetch failed"), apiError("Selected isolate was not clean", 500), { parked: true, until: 7 }]);
      expect(await (await held).park()).toEqual({ token: "tok", until: 7 });
      expect(s.ops).toEqual(["take", "park", "park", "park"]);
    });

    test("a park the server refuses, says no to, or never answers ends as a release, keeping no place", async () => {
      // An older server has no park (it refuses the op as a 400), and a holder that lost the lease has no turn to park.
      for (const answer of [apiError("The server did not accept this request", 400), { parked: false }]) {
        const { s, held } = hold([answer]);
        expect(await (await held).park()).toBeNull();
        expect(s.ops).toEqual(["take", "park", "release"]);
      }
      const { s, held } = hold([new Error("fetch failed"), new Error("fetch failed"), new Error("fetch failed")]);
      expect(await (await held).park()).toBeNull();
      expect(s.ops).toEqual(["take", "park", "park", "park", "release"]);
    });
  });
});
