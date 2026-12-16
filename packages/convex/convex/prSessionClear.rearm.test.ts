import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { BARE, NOW, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

// A stamp says "judged for this end". A link stamped for an end that is gone (none recorded, or the end
// before a reopen) must not shut the session out of every later settle.

describe("a stamp that no longer matches the pull request's end", () => {
  test("a pull request with no recorded end is stamped 0, then ends while the session works: the settle after it closes the session", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.daemon(s, "working");
    await w.link(s);
    // Merged, but no webhook has written when.
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.pr, { state: "merged" } as any));
    await w.verdict(s, "done");
    expect(await w.stamps()).toEqual([0]);
    // The end arrives while the session is still going: it is not judged for good.
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.pr, { merged_at: NOW - 120_000, closed_at: NOW - 120_000 } as any));
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null]);
    await w.settle(s);
    await w.verdict(s, "done");
    expect((await w.jobs()).map((j) => j.name)).toContain("clearForSettledSession");
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("a pull request reopened and merged again while the session works: the second end is judged when it settles", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    const first = NOW - 60 * 60_000;
    await w.link(s);
    await w.end("merged", first);
    // The person wrote to it after the first merge: judged for good, and the session stays.
    await w.t.run(async (ctx) => ctx.db.patch(s, { last_person_turn_at: first + 5 * 60_000 } as any));
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([first]);
    // Reopened, and merged again while the agent is on it.
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.pr, { state: "open", merged_at: undefined, closed_at: undefined } as any));
    await w.daemon(s, "working");
    await w.end("merged", NOW - 120_000);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([null]);
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("a link judged for good against its own end keeps its stamp: a redelivery changes nothing", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const stamped = await w.stamps();
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual(stamped);
  });
});
