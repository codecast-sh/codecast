import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { clearSessionsForEndedPr } from "./prSessionClear";
import { BARE, DAY, NOW, refs, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

/** A session whose turn the merge woke: it is running when the pull request ends. */
async function mergedWhileWorking(w: Awaited<ReturnType<typeof world>>, extra: Record<string, unknown> = {}) {
  const s = await w.session(w.ids.ana, { ...BARE, ...extra });
  await w.daemon(s, "working");
  await w.link(s);
  await w.end("merged", NOW - 10 * 60_000);
  return s;
}

describe("a session that settles after its pull request ended", () => {
  test("working at the merge, settled as done minutes later: it is closed then", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    expect(await w.clear()).toEqual({ cleared: 0 });
    // Still going: not judged for good, and no timer is asked for.
    expect(await w.stamps()).toEqual([null]);
    expect(await w.jobs()).toEqual([]);
    // Its turn ends and the settle check reads it as done.
    await w.settle(s);
    await w.verdict(s, "done");
    expect((await w.jobs()).map((j) => j.name)).toEqual(["clearForSettledSession"]);
    expect((await w.drain()).map((r) => r.cleared)).toEqual([1]);
    expect(await w.hidden(s)).toBe(true);
    expect((await w.kills()).map((k) => !!k.keep_workspace)).toEqual([true]);
    expect((await w.stamps())[0]).toBeGreaterThan(0);
  });

  test("a done pin settles it too, the same way", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    await w.clear();
    await w.settle(s);
    await w.pinDone(s);
    expect((await w.jobs()).map((j) => j.name)).toEqual(["clearForSettledSession"]);
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("the merge's own wake settles as needing input, then done: it stays while it asks and closes once it is done", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    // The merge woke the agent: a machine-delivered turn, nobody typed.
    await w.t.run(async (ctx) => ctx.db.patch(s, { last_turn_at: NOW - 9 * 60_000, last_turn_origin: "machine" } as any));
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "needs_input");
    // Only a done reading asks for another look.
    expect(await w.jobs()).toEqual([]);
    expect(await w.hidden(s)).toBe(false);
    expect(await w.stamps()).toEqual([null]);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("a person answers after the merge: the done reading that follows leaves the session open, and it is not looked at again", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "needs_input");
    // Five minutes after the merge the person types an unrelated request, and the agent answers it.
    const typed = NOW - 5 * 60_000;
    await w.t.run(async (ctx) => ctx.db.patch(s, { last_person_turn_at: typed, last_turn_at: typed, last_turn_origin: "person" } as any));
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
    expect(await w.kills()).toEqual([]);
    // Judged for good: their engagement is an answer, so no later settle asks again.
    expect(await w.stamps()).toEqual([expect.any(Number)]);
    const asked = (await w.jobs()).length;
    await w.verdict(s, "done");
    expect((await w.jobs()).length).toBe(asked);
  });

  test("a person who typed before the pull request ended does not hold it: that is the task that ended in the merge", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    await w.t.run(async (ctx) => ctx.db.patch(s, { last_person_turn_at: NOW - 60 * 60_000, last_turn_at: NOW - 60 * 60_000, last_turn_origin: "person" } as any));
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("a person who typed after the end holds it on the end's own run too", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => ctx.db.patch(s, { last_person_turn_at: NOW - 1000, last_turn_at: NOW - 1000, last_turn_origin: "person" } as any));
    await w.link(s);
    await w.end("merged", NOW - 10 * 60_000);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a done settle on a session something still asks about is judged again and left alone", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    await w.clear();
    await w.settle(s);
    await w.decide(s, w.ids.ana);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
    expect(await w.stamps()).toEqual([null]);
  });

  test("the same rules hold: a pinned or snoozed session settles and stays", async () => {
    const w = await world();
    const pinned = await mergedWhileWorking(w, { inbox_pinned_at: NOW - 1000 });
    const snoozed = await w.session(w.ids.ana, { ...BARE, inbox_snoozed_until: NOW + DAY });
    await w.daemon(snoozed, "working");
    await w.link(snoozed);
    await w.clear();
    for (const s of [pinned, snoozed]) {
      await w.settle(s);
      await w.verdict(s, "done");
    }
    await w.drain();
    for (const s of [pinned, snoozed]) expect(await w.hidden(s)).toBe(false);
  });

  test("another pull request it committed to is still open: it waits for that one", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    // A second pull request, open.
    const other = await w.t.run(async (ctx) => {
      const pr = await ctx.db.insert("pull_requests", {
        team_id: w.ids.team, github_pr_id: 556, repository: "acme/app", number: 13, title: "Follow-up", body: "", state: "open",
        author_github_username: "ana", linked_session_ids: [s], created_at: 1, updated_at: 1,
      } as any);
      await ctx.db.insert("pull_request_sessions", { pull_request_id: pr, conversation_id: s, tier: "committed", pr_number: 13, team_id: w.ids.team } as any);
      return pr;
    });
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
    expect(await w.stamps()).toEqual([null, null]);
    // The other one merges: its own run judges the session, now that it is settled.
    await w.t.run(async (ctx) => ctx.db.patch(other, { state: "merged", merged_at: NOW - 1000, closed_at: NOW - 1000 }));
    await w.t.mutation(refs().clearForClosedPr, { pr: other });
    expect(await w.hidden(s)).toBe(true);
  });

  test("a merge from before the person turned the setting on does not close it", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    // Ana switched the setting on after the pull request merged.
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.ana, { clear_sessions_on_pr_at: NOW } as any));
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
  });

  test("a pull request that ended days ago is not taken for the cause of a session finished for something else", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.link(s);
    await w.end("merged", NOW - 4 * DAY);
    // The person came back to the session days later and the agent settled again.
    await w.verdict(s, "done");
    expect(await w.jobs()).toEqual([]);
    expect(await w.hidden(s)).toBe(false);
  });
});

describe("restoring and looping", () => {
  test("a session the person restored stays restored through every later settle", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
    const asked = (await w.jobs()).length;
    // The web's restore: the dismissal goes, the close marker stays (inert).
    await w.t.run(async (ctx) => ctx.db.patch(s, { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_snoozed_until: null, inbox_killed_at: null } as any));
    expect(await w.hidden(s)).toBe(false);
    await w.verdict(s, "done");
    await w.pinDone(s);
    // The link carries the end it was closed for: no settle asks again, and the person's restore holds.
    expect((await w.jobs()).length).toBe(asked);
    await w.drain();
    expect(await w.hidden(s)).toBe(false);
  });

  test("closing a session on a settle asks for nothing more, and a second settle finds nothing to do", async () => {
    const w = await world();
    const s = await mergedWhileWorking(w);
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    const log = await w.drain();
    expect(log).toHaveLength(1);
    expect(await w.jobs()).toHaveLength(1);
    await w.verdict(s, "done");
    // The earlier job is still on the list as run; no new one came.
    expect(await w.jobs()).toHaveLength(1);
  });

  test("a session settled before the merge is closed by the merge's own run, and its later settles do nothing", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    await w.verdict(s, "done");
    expect(await w.jobs()).toEqual([]);
  });
});

describe("when nobody opted in", () => {
  test("a settle on a session of someone who has the setting off asks for nothing", async () => {
    const w = await world(null);
    const s = await mergedWhileWorking(w);
    await w.clear();
    await w.settle(s);
    await w.verdict(s, "done");
    await w.pinDone(s);
    expect(await w.jobs()).toEqual([]);
  });

  test("a settle on a session that has no pull request asks for nothing", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana, { ...BARE });
    await w.verdict(s, "done");
    expect(await w.jobs()).toEqual([]);
  });
});

describe("a close that nobody asked for writes nothing", () => {
  const snapshot = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) => JSON.stringify({
    links: await ctx.db.query("pull_request_sessions").collect(),
    convs: await ctx.db.query("conversations").collect(),
    triage: await ctx.db.query("session_viewer_triage").collect(),
    cmds: await ctx.db.query("daemon_commands").collect(),
  }));

  test("nobody in the deployment has the setting on: no link is stamped, no owner is read, nothing changes", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any));
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any));
    await w.link(s);
    await w.end("merged");
    const before = await snapshot(w);
    const read: string[] = [];
    await w.t.run(async (ctx) => {
      const db = new Proxy(ctx.db as any, {
        get(target, key) {
          if (key === "query") return (table: string) => { read.push(table); return target.query(table); };
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      expect(await clearSessionsForEndedPr({ db, scheduler: ctx.scheduler } as any, w.ids.pr)).toEqual({ cleared: 0 });
    });
    expect(await snapshot(w)).toBe(before);
    // One look at who has the setting on, and nothing else: no links, owners or team members.
    expect(read).toEqual(["users"]);
  });

  test("someone else has it on but this session's owners do not: only the link is stamped and no team is read", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    const before = await snapshot(w);
    const read: string[] = [];
    await w.t.run(async (ctx) => {
      const db = new Proxy(ctx.db as any, {
        get(target, key) {
          if (key === "query") return (table: string) => { read.push(table); return target.query(table); };
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      expect(await clearSessionsForEndedPr({ db, scheduler: ctx.scheduler } as any, w.ids.pr)).toEqual({ cleared: 0 });
    });
    // Judged for this end: the link alone changes.
    expect((await snapshot(w)).replace(/"cleared_for":\d+,/, "")).toBe(before);
    expect(read).not.toContain("team_memberships");
  });

  test("a team session whose members all have it off: one bounded read of the team, the link judged", async () => {
    const w = await world(null);
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined, clear_sessions_on_pr_at: undefined } as any));
    // Someone elsewhere has it on, so the deployment gate does not end it.
    await w.t.run(async (ctx) => { await ctx.db.insert("users", { name: "Cy", clear_sessions_on_pr: "merged", clear_sessions_on_pr_at: 1 } as any); });
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any));
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.stamps()).toEqual([expect.any(Number)]);
    expect(await w.hidden(s)).toBe(false);
  });
});
