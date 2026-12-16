import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { clearSessionsForEndedPr, setClearSessionsOnPrFor } from "./prSessionClear";
import { internal } from "./_generated/api";
import { MERGED_AT, NOW, REPO, refs, world, type Mode } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

// A session committed to several pull requests leaves the inbox when the last of
// them ends, not when the first one does. Synthetic data only.

/** What the web's restoreSession sends (store/inboxStore.ts): the dismissal and the rest clear, inbox_closed_at stays behind, inert. */
const restoreWith = (w: Awaited<ReturnType<typeof world>>, conv: any) => w.t.withIdentity({ subject: `${w.ids.ana}|session` }).mutation(api.dispatch.dispatch, {
  action: "restoreSession", args: [String(conv)],
  patches: { conversations: { [String(conv)]: { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_snoozed_until: null, inbox_killed_at: null } } },
});

/** The world plus a second pull request (B, number 13); the world's own is A. */
async function twoPrs(mode: Mode | null = "merged") {
  const w = await world(mode);
  const b = await w.t.run(async (ctx) => ctx.db.insert("pull_requests", {
    team_id: w.ids.team, github_pr_id: 556, repository: REPO, number: 13, title: "Follow up", body: "", state: "open",
    author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1,
  } as any));
  const linkB = (conv: any, tier: "observed" | "committed" = "committed") => w.t.run(async (ctx) => {
    const pr = (await ctx.db.get(b))!;
    await ctx.db.patch(b, { linked_session_ids: [...pr.linked_session_ids, conv] });
    await ctx.db.insert("pull_request_sessions", { pull_request_id: b, conversation_id: conv, tier, pr_number: 13, team_id: w.ids.team } as any);
  });
  const endB = (state: "merged" | "closed", at = MERGED_AT + 1000) => w.t.run(async (ctx) => {
    await ctx.db.patch(b, state === "merged" ? { state, merged_at: at, closed_at: at } : { state, closed_at: at });
  });
  const clearB = () => w.t.mutation(refs().clearForClosedPr, { pr: b }) as Promise<{ cleared: number }>;
  const stampsOf = () => w.t.run(async (ctx) => Object.fromEntries((await ctx.db.query("pull_request_sessions").collect()).map((l: any) => [l.pr_number, l.cleared_for ?? null])));
  return { ...w, b, linkB, endB, clearB, stampsOf };
}

describe("a session on several pull requests", () => {
  test("stays while another pull request it committed to is open, and closes when that one merges", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
    expect(await w.kills()).toEqual([]);
    // Held, not judged: the link is not stamped, so the last pull request's own run can still pick it up, and no recheck is asked.
    expect(await w.stampsOf()).toEqual({ 12: null, 13: null });
    expect(await w.jobs()).toEqual([]);
    await w.endB("merged");
    expect(await w.clearB()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
    expect((await w.kills()).map((k) => !!k.keep_workspace)).toEqual([true]);
  });

  test("a draft pull request is open too", async () => {
    const w = await twoPrs();
    await w.t.run(async (ctx) => ctx.db.patch(w.b, { draft: true } as any));
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a pull request it only observed does not hold it", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s, "observed");
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });

  test.each(["merged", "merged_or_closed"] as const)("merged first, the other closed without merging, under %s: the close of the last one clears it", async (mode) => {
    const w = await twoPrs(mode);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    await w.endB("closed");
    // The merge of the first is what the person asked for, and it only waited for the second to end.
    expect(await w.clearB()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });

  test.each([
    ["merged", 0],
    ["merged_or_closed", 1],
  ] as const)("closed without merging first, the other closed without merging too, under %s", async (mode, cleared) => {
    const w = await twoPrs(mode);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("closed");
    await w.clear();
    await w.endB("closed");
    expect(await w.clearB()).toEqual({ cleared });
    expect(await w.hidden(s)).toBe(cleared === 1);
  });

  test("closed first and merged second clears it, under either setting", async () => {
    for (const mode of ["merged", "merged_or_closed"] as const) {
      const w = await twoPrs(mode);
      const s = await w.session(w.ids.ana);
      await w.link(s);
      await w.linkB(s);
      await w.end("closed");
      await w.clear();
      expect(await w.hidden(s)).toBe(false);
      await w.endB("merged");
      expect(await w.clearB()).toEqual({ cleared: 1 });
      expect(await w.hidden(s)).toBe(true);
    }
  });

  test("a redelivered close of the first does not close what the person restored after the last one ended", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("merged");
    await w.clear();
    await w.endB("merged");
    await w.clearB();
    expect(await w.hidden(s)).toBe(true);
    await restoreWith(w, s);
    // The web leaves its close marker behind, inert: only the stamps of both pull requests keep a redelivery out.
    expect((await w.row(s)).inbox_closed_at).toBeGreaterThan(0);
    expect(await w.hidden(s)).toBe(false);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.clearB()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
    expect(NOW).toBeGreaterThan(0);
  });

  test("a session closed once and restored is cleared again when a later pull request ends", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    await restoreWith(w, s);
    expect(await w.hidden(s)).toBe(false);
    await w.linkB(s);
    await w.endB("merged");
    expect(await w.clearB()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });

  test("a close marker left behind with no dismissal does not count as out of the inbox, on the row or on a team triage row", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana, { inbox_closed_at: 123 });
    const team = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: team, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(team, { team_owner_team_id: w.ids.team } as any);
      await ctx.db.insert("session_viewer_triage", { user_id: w.ids.ana, conversation_id: team, inbox_closed_at: 123, updated_at: NOW } as any);
    });
    await w.link(s);
    await w.link(team);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 2 });
    expect(await w.hidden(s)).toBe(true);
  });

  test("a merge judged long ago does not make a later close count as a merge: the setting that clears on merge only does not clear on it", async () => {
    const w = await twoPrs("merged");
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    await restoreWith(w, s);
    await w.linkB(s);
    await w.endB("closed");
    expect(await w.clearB()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("observed links do not count toward the bound on a session's links, so one committed pull request alone does not hold it", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 60; i++) await ctx.db.insert("pull_request_sessions", { pull_request_id: w.b, conversation_id: s, tier: "observed", pr_number: 13, team_id: w.ids.team } as any);
    });
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(true);
  });

  test("more committed pull requests than the bound hold the session, as one that may have an open one", async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 55; i++) await ctx.db.insert("pull_request_sessions", { pull_request_id: w.b, conversation_id: s, tier: "committed", pr_number: 13, team_id: w.ids.team } as any);
    });
    // B has ended, so only the bound can hold it.
    await w.endB("merged");
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });
});

describe("a merge counts only after the person turned the setting on", () => {
  const OLD = NOW - 7_200_000;

  test("an old merged pull request does not turn a later close into a merge, in the setting that clears on merge only", async () => {
    const w = await twoPrs("merged");
    const c = await w.t.run(async (ctx) => ctx.db.insert("pull_requests", {
      team_id: w.ids.team, github_pr_id: 557, repository: REPO, number: 14, title: "Old", body: "", state: "merged", merged_at: OLD, closed_at: OLD,
      author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1,
    } as any));
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => { await ctx.db.insert("pull_request_sessions", { pull_request_id: c, conversation_id: s, tier: "committed", pr_number: 14, team_id: w.ids.team } as any); });
    await w.linkB(s);
    await w.endB("closed");
    expect(await w.clearB()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
    // The same session when the old pull request merged after the person turned it on: that merge counts.
    const v = await twoPrs("merged");
    const c2 = await v.t.run(async (ctx) => ctx.db.insert("pull_requests", {
      team_id: v.ids.team, github_pr_id: 557, repository: REPO, number: 14, title: "Recent", body: "", state: "merged", merged_at: NOW - 1800_000, closed_at: NOW - 1800_000,
      author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1,
    } as any));
    const s2 = await v.session(v.ids.ana);
    await v.t.run(async (ctx) => { await ctx.db.insert("pull_request_sessions", { pull_request_id: c2, conversation_id: s2, tier: "committed", pr_number: 14, team_id: v.ids.team } as any); });
    await v.linkB(s2);
    await v.endB("closed");
    expect(await v.clearB()).toEqual({ cleared: 1 });
  });

  test("a person who turns the setting on after a pull request merged does not get that merge counted", async () => {
    const w = await twoPrs(null);
    const c = await w.t.run(async (ctx) => ctx.db.insert("pull_requests", {
      team_id: w.ids.team, github_pr_id: 557, repository: REPO, number: 14, title: "Old", body: "", state: "merged", merged_at: NOW - 60_000, closed_at: NOW - 60_000,
      author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1,
    } as any));
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => { await ctx.db.insert("pull_request_sessions", { pull_request_id: c, conversation_id: s, tier: "committed", pr_number: 14, team_id: w.ids.team } as any); });
    await w.linkB(s);
    // She turns it on now, through the writer: the pull request merged before that.
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged"));
    expect((await w.row(w.ids.ana)).clear_sessions_on_pr_at).toBeGreaterThan(NOW - 1000);
    await w.endB("closed");
    expect(await w.clearB()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a setting with no date counts no other pull request's merge", async () => {
    const w = await twoPrs("merged");
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.ana, { clear_sessions_on_pr_at: undefined } as any));
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("merged");
    await w.clear();
    await w.endB("closed");
    expect(await w.clearB()).toEqual({ cleared: 0 });
  });

  test("the writer dates a switch on, keeps the date while it stays on, and drops it when it goes off", async () => {
    const w = await world(null);
    const at = async () => (await w.row(w.ids.ana)).clear_sessions_on_pr_at;
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged"));
    const first = await at();
    expect(first).toBeGreaterThan(0);
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged_or_closed"));
    expect(await at()).toBe(first);
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, null));
    expect(await at()).toBeUndefined();
  });
});

describe("what a close reads of the session's other pull requests", () => {
  const countLinkReads = (w: Awaited<ReturnType<typeof twoPrs>>) => w.t.run(async (ctx) => {
    let reads = 0;
    const db = new Proxy(ctx.db as any, {
      get(target, key) {
        if (key === "query") return (table: string) => {
          const q = target.query(table);
          return table === "pull_request_sessions" ? { withIndex: (name: string, f: any) => { if (name === "by_conversation_tier_cleared") reads++; return q.withIndex(name, f); } } : q;
        };
        const v = target[key];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const out = await clearSessionsForEndedPr({ db, scheduler: ctx.scheduler } as any, w.ids.pr);
    return { reads, cleared: out.cleared };
  });

  test("nobody opted in: no other pull request is read", async () => {
    const w = await twoPrs(null);
    for (let i = 0; i < 4; i++) {
      const s = await w.session(w.ids.ana);
      await w.link(s);
      await w.linkB(s);
    }
    await w.end("merged");
    expect(await countLinkReads(w)).toEqual({ reads: 0, cleared: 0 });
  });

  test("an owner opted in: each judged session reads its own links once", async () => {
    const w = await twoPrs("merged");
    for (let i = 0; i < 4; i++) await w.link(await w.session(w.ids.ana));
    await w.end("merged");
    expect(await countLinkReads(w)).toEqual({ reads: 4, cleared: 4 });
  });
});

describe("a pull request that ends without a close webhook", () => {
  const jobsFor = (w: Awaited<ReturnType<typeof twoPrs>>, pr: any) => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j: any) => String(j.name).includes("prSessionClear") && String(j.args?.[0]?.pr) === String(pr)).length);
  const heldOnB = async () => {
    const w = await twoPrs();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.linkB(s);
    await w.end("merged");
    await w.clear();
    expect(await w.hidden(s)).toBe(false);
    return { w, s };
  };

  test("the state patch schedules the clear, and running it judges the held session", async () => {
    const { w, s } = await heldOnB();
    await w.t.mutation(internal.pull_requests.updatePRState, { github_pr_id: 556, state: "merged", merged_at: MERGED_AT + 1000 });
    expect(await jobsFor(w, w.b)).toBe(1);
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });

  test("the list sync schedules it too, on the move out of open only", async () => {
    const { w, s } = await heldOnB();
    const row = { team_id: w.ids.team, github_pr_id: 556, repository: REPO, number: 13, title: "Follow up", body: "", author_github_username: "ana", created_at: 1, updated_at: NOW + 1000 };
    await w.t.mutation(internal.pull_requests.syncPRFromGitHub, { ...row, state: "open" });
    expect(await jobsFor(w, w.b)).toBe(0);
    await w.t.mutation(internal.pull_requests.syncPRFromGitHub, { ...row, updated_at: NOW + 2000, state: "closed", closed_at: MERGED_AT + 1000 });
    expect(await jobsFor(w, w.b)).toBe(1);
    // Seen again after it ended: nothing more to ask.
    await w.t.mutation(internal.pull_requests.syncPRFromGitHub, { ...row, updated_at: NOW + 3000, state: "closed", closed_at: MERGED_AT + 1000 });
    expect(await jobsFor(w, w.b)).toBe(1);
    await w.drain();
    expect(await w.hidden(s)).toBe(true);
  });
});
