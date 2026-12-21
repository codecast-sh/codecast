import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { NOW, BARE, world } from "./prSessionClear.testkit";
import { setClearSessionsOnPrFor } from "./prSessionClear";

setDefaultTimeout(60_000);

describe("clear sessions when their pull request ends", () => {
  test("off by default: a merge dismisses nothing", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a merge closes the owner's committed session, as a person's Close does: the process stops, nothing is retired", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const after = await w.row(s);
    expect(after.inbox_dismissed_at).toBeGreaterThan(0);
    // A close writes both stamps equal (isClosePatch), never the kill's markers.
    expect(after.inbox_closed_at).toBe(after.inbox_dismissed_at);
    expect(after.inbox_killed_at).toBeUndefined();
    expect(after.status).toBe("active");
    // The process stops and the worktree stays: the session wakes into its own folder.
    expect((await w.kills()).map((k) => [k.conversation_id, !!k.keep_workspace])).toEqual([[String(s), true]]);
    // Undo is the restore every close has: clear both stamps and the card is back.
    await w.t.run(async (ctx) => ctx.db.patch(s, { inbox_dismissed_at: undefined, inbox_closed_at: undefined }));
    expect(await w.hidden(s)).toBe(false);
  });

  test("an observed link is left alone, a committed one is cleared", async () => {
    const w = await world();
    const watcher = await w.session(w.ids.ana);
    const author = await w.session(w.ids.ana);
    await w.link(watcher, "observed");
    await w.link(author, "committed");
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(watcher)).toBe(false);
    expect(await w.hidden(author)).toBe(true);
  });

  test("only the owner's own sessions: a teammate's session on the same PR stays, whatever the owner chose", async () => {
    const w = await world("merged");
    const mine = await w.session(w.ids.ana);
    const theirs = await w.session(w.ids.bo);
    await w.link(mine);
    await w.link(theirs);
    await w.end("merged");
    await w.clear();
    expect(await w.hidden(mine)).toBe(true);
    // Bo opted in too, so Bo's own session clears; Ana's setting never reaches it.
    expect(await w.hidden(theirs)).toBe(true);

    const w2 = await world("merged");
    await w2.t.run(async (ctx) => ctx.db.patch(w2.ids.bo, { clear_sessions_on_pr: undefined }));
    const mine2 = await w2.session(w2.ids.ana);
    const theirs2 = await w2.session(w2.ids.bo);
    await w2.link(mine2);
    await w2.link(theirs2);
    await w2.end("merged");
    expect(await w2.clear()).toEqual({ cleared: 1 });
    expect(await w2.hidden(mine2)).toBe(true);
    expect(await w2.hidden(theirs2)).toBe(false);
  });

  test("the owner decides, not the runner: Ana runs a session assigned to Bo", async () => {
    // Ana (the runner) opted in, Bo (the owner, whose inbox it is in) did not: it stays.
    const runnerOnly = await world("merged");
    await runnerOnly.t.run(async (ctx) => ctx.db.patch(runnerOnly.ids.bo, { clear_sessions_on_pr: undefined }));
    const s1 = await runnerOnly.session(runnerOnly.ids.ana);
    await runnerOnly.ownedBy(s1, runnerOnly.ids.bo);
    await runnerOnly.link(s1);
    await runnerOnly.end("merged");
    expect(await runnerOnly.clear()).toEqual({ cleared: 0 });
    expect(await runnerOnly.hidden(s1)).toBe(false);

    // Bo (the owner) opted in, Ana (the runner) did not: it clears.
    const ownerOnly = await world(null);
    const s2 = await ownerOnly.session(ownerOnly.ids.ana);
    await ownerOnly.ownedBy(s2, ownerOnly.ids.bo);
    await ownerOnly.link(s2);
    await ownerOnly.end("merged");
    expect(await ownerOnly.clear()).toEqual({ cleared: 1 });
    expect(await ownerOnly.hidden(s2)).toBe(true);
  });

  test("a shared row with more owners than one run reads stays, however many of them opted in", async () => {
    const w = await world();
    const owners: any[] = [w.ids.ana];
    await w.t.run(async (ctx) => {
      for (let i = 0; i < 50; i++) owners.push(await ctx.db.insert("users", { name: `Owner ${i}`, clear_sessions_on_pr: "merged" } as any));
    });
    const s = await w.session(w.ids.ana);
    await w.ownedBy(s, ...owners);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a session with several owners clears only when every one of them opted in, since the close is on the row they share", async () => {
    const w = await world("merged");
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined }));
    const s = await w.session(w.ids.ana);
    await w.ownedBy(s, w.ids.ana, w.ids.bo);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);

    const both = await world("merged");
    const s2 = await both.session(both.ids.ana);
    await both.ownedBy(s2, both.ids.ana, both.ids.bo);
    await both.link(s2);
    await both.end("merged");
    expect(await both.clear()).toEqual({ cleared: 1 });
    expect(await both.hidden(s2)).toBe(true);
  });

  test("a session still running, asking the person, pinned, set aside or parked on a wake is left alone", async () => {
    const w = await world();
    const poll = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined });
    await w.poll(poll);
    const prompt = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined });
    await w.daemon(prompt, "permission_blocked");
    const decided = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined });
    await w.decide(decided, w.ids.ana);
    const pinned = await w.session(w.ids.ana, { inbox_pinned_at: NOW - 1000 });
    const snoozed = await w.session(w.ids.ana, { inbox_snoozed_until: NOW + 86_400_000 });
    const working = await w.session(w.ids.ana);
    await w.daemon(working, "working");
    const stashed = await w.session(w.ids.ana, { inbox_stashed_at: NOW - 1000, inbox_stash_hidden: true });
    const finished = await w.session(w.ids.ana);
    const all = [poll, prompt, decided, pinned, snoozed, working, stashed];
    for (const s of [...all, finished]) await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    for (const s of all) expect(await w.hidden(s)).toBe(false);
    expect(await w.hidden(finished)).toBe(true);
  });

  test("an idle session the settle check read as done is finished, with or without a done pin", async () => {
    const w = await world();
    const idle = await w.session(w.ids.ana, { ...BARE, settle_verdict: "done", settle_verdict_at: NOW });
    await w.link(idle);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(idle)).toBe(true);
  });

  test("an idle session nobody read as done stays: no verdict yet, a stale or contrary one, a failed turn, a wake nobody holds, an old claim", async () => {
    const w = await world();
    const day = 86_400_000;
    const stays = [
      // The last turn asks a question in prose and the settle check has not spoken yet: the inbox keeps it needing the person.
      await w.session(w.ids.ana, { ...BARE, last_message_role: "assistant", last_message_preview: "Merged. Should I also delete the old API?" }),
      await w.session(w.ids.ana, { ...BARE }),
      // A verdict older than the last turn belongs to an earlier settle.
      await w.session(w.ids.ana, { ...BARE, settle_verdict: "done", settle_verdict_at: NOW - 3 * day }),
      await w.session(w.ids.ana, { ...BARE, settle_verdict: "needs_input", settle_verdict_at: NOW - 3 * day }),
      await w.session(w.ids.ana, { ...BARE, settle_verdict: "machine_wait", settle_verdict_at: NOW }),
      await w.session(w.ids.ana, { ...BARE, thread_state_status: "dormant", thread_state: "Waiting", thread_state_at: NOW - 40 * day, updated_at: NOW - 40 * day }),
      // A failed turn, whatever else the row says.
      await w.session(w.ids.ana, { ...BARE, settle_verdict: "done", settle_verdict_at: NOW, session_error: "Turn failed: connection reset" }),
      await w.session(w.ids.ana, { session_error: "Turn failed: connection reset" }),
    ];
    for (const s of stays) await w.link(s);
    await w.end("merged");
    await w.clear();
    for (const [i, s] of stays.entries()) expect([i, await w.hidden(s)]).toEqual([i, false]);
  });

  test("a done session with a pending blocking decision in its owner's queue stays", async () => {
    const w = await world();
    const decided = await w.session(w.ids.ana);
    await w.decide(decided, w.ids.ana);
    const other = await w.session(w.ids.ana);
    // Someone else's question about it is not the owner's to answer.
    await w.decide(other, w.ids.bo);
    await w.link(decided);
    await w.link(other);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(decided)).toBe(false);
    expect(await w.hidden(other)).toBe(true);
  });

  test("the same idle session with an open question of any kind stays: a poll, a permission prompt, a pending decision, a child's prompt", async () => {
    const w = await world();
    const bare = { ...BARE, settle_verdict: "done", settle_verdict_at: NOW };
    const poll = await w.session(w.ids.ana, bare);
    await w.poll(poll);
    const prompt = await w.session(w.ids.ana, bare);
    await w.daemon(prompt, "permission_blocked");
    const decided = await w.session(w.ids.ana, bare);
    await w.decide(decided, w.ids.ana);
    // Another person's question about it does not hold it: only the opted-in owner's queue counts.
    const lead = await w.session(w.ids.ana, bare);
    const child = await w.session(w.ids.ana, { ...bare, parent_conversation_id: lead, is_subagent: true, updated_at: NOW - 1000 });
    await w.daemon(child, "permission_blocked");
    for (const s of [poll, prompt, decided, lead]) await w.link(s);
    await w.end("merged");
    await w.clear();
    for (const s of [poll, prompt, decided, lead]) expect(await w.hidden(s)).toBe(false);
  });

  test("an explicit hold on an idle session keeps it: a blocked pin, an unresolved error, a settle verdict that says it needs the person, a dead process", async () => {
    const w = await world();
    const blocked = await w.session(w.ids.ana, { thread_state_status: "blocked", thread_state: "Waiting on a key" });
    const errored = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined, pending_api_error: true, pending_api_error_kind: "login" });
    const verdict = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined, settle_verdict: "needs_input", settle_verdict_at: NOW });
    // Its process died with output nobody read: the inbox says a person must look.
    const died = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined });
    await w.daemon(died, "stopped");
    for (const s of [blocked, errored, verdict, died]) await w.link(s);
    await w.end("merged");
    await w.clear();
    for (const s of [blocked, errored, verdict, died]) expect(await w.hidden(s)).toBe(false);
  });

  test("a closed, unmerged pull request clears only under the second option", async () => {
    const merged = await world("merged");
    const a = await merged.session(merged.ids.ana);
    await merged.link(a);
    await merged.end("closed");
    expect(await merged.clear()).toEqual({ cleared: 0 });
    expect(await merged.hidden(a)).toBe(false);

    const both = await world("merged_or_closed");
    const b = await both.session(both.ids.ana);
    await both.link(b);
    await both.end("closed");
    expect(await both.clear()).toEqual({ cleared: 1 });
    expect(await both.hidden(b)).toBe(true);
  });

  test("a pull request that is still open clears nothing", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a nested subagent rides with its closed lead as it does under the Close gesture, and is never judged on its own", async () => {
    const w = await world();
    const lead = await w.session(w.ids.ana);
    // A subagent that stopped long ago: one still producing keeps its lead running, and the lead is left alone.
    const child = await w.session(w.ids.ana, { parent_conversation_id: lead, is_subagent: true, updated_at: NOW - 3_600_000 });
    await w.link(lead);
    await w.link(child);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(lead)).toBe(true);
    // A finished child stays nested under the closed lead and comes back with it (cleanup.ts cascadeHideToNestedChildren).
    expect((await w.row(child)).inbox_killed_at).toBeUndefined();
  });

  test("a team session is cleared for each owner who opted in, on that owner's own triage row", async () => {
    const w = await world();
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined }));
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
    });
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(false);
    const triage = await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect());
    expect(triage.map((r: any) => [String(r.user_id), String(r.conversation_id)])).toEqual([[String(w.ids.ana), String(s)]]);
    expect(triage[0].inbox_dismissed_at).toBeGreaterThan(0);
    // The same end as a personal session's: a close, nothing retired, no teardown command.
    expect(triage[0].inbox_closed_at).toBe(triage[0].inbox_dismissed_at);
    expect((await w.row(s)).inbox_killed_at).toBeUndefined();
    expect(await w.kills()).toEqual([]);
  });

  test("a team session is closed for every opted-in member of its owning team, each on their own row", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
    });
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const triage = await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect());
    expect(triage.map((r: any) => String(r.user_id)).sort()).toEqual([String(w.ids.ana), String(w.ids.bo)].sort());
    expect(await w.hidden(s)).toBe(false);
  });

  test("a team session's pin and stash are the owner's own, read from their triage row", async () => {
    const w = await world();
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: undefined }));
    const pinned = await w.session(w.ids.ana);
    const stashed = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      for (const s of [pinned, stashed]) {
        await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
        await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
      }
      await ctx.db.insert("session_viewer_triage", { user_id: w.ids.ana, conversation_id: pinned, inbox_pinned_at: NOW - 1000, updated_at: NOW } as any);
      await ctx.db.insert("session_viewer_triage", { user_id: w.ids.ana, conversation_id: stashed, inbox_stashed_at: NOW - 1000, inbox_stash_hidden: true, updated_at: NOW } as any);
    });
    await w.link(pinned);
    await w.link(stashed);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
  });

  test("a team session's question holds it for the owner who is asked only: the others' triage rows close", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
    });
    await w.decide(s, w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const closed = (await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect())).filter((r: any) => r.inbox_closed_at).map((r: any) => String(r.user_id));
    expect(closed).toEqual([String(w.ids.bo)]);
  });

  test("on a shared row one owner's question holds the close for all of them", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.ownedBy(s, w.ids.ana, w.ids.bo);
    await w.decide(s, w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a team member's own snooze keeps the session for them, a dim does not, and the other members are still cleared", async () => {
    const w = await world();
    const snoozed = await w.session(w.ids.ana);
    const dimmed = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      for (const s of [snoozed, dimmed]) {
        await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
        await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
      }
      // Ana's reminder on one, due already (it woke and waits for her); Bo's dim on the other.
      await ctx.db.insert("session_viewer_triage", { user_id: w.ids.ana, conversation_id: snoozed, inbox_snoozed_until: NOW - 1000, updated_at: NOW } as any);
      await ctx.db.insert("session_viewer_triage", { user_id: w.ids.bo, conversation_id: dimmed, inbox_dimmed_at: NOW - 1000, updated_at: NOW } as any);
    });
    await w.link(snoozed);
    await w.link(dimmed);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 2 });
    const closedFor = async (conv: any) => (await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect()))
      .filter((r: any) => String(r.conversation_id) === String(conv) && r.inbox_closed_at).map((r: any) => String(r.user_id)).sort();
    // Ana's snooze holds it for her only: Bo's own row is closed.
    expect(await closedFor(snoozed)).toEqual([String(w.ids.bo)]);
    expect(await closedFor(dimmed)).toEqual([String(w.ids.ana), String(w.ids.bo)].sort());
  });

  test("a second run changes nothing, and a person's undo is not undone by a redelivered close", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const first = await w.row(s);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.row(s)).toEqual(first);

    // The person restores it (dispatch's restore clears both stamps), then GitHub redelivers the close.
    await w.t.run(async (ctx) => ctx.db.patch(s, { inbox_dismissed_at: undefined, inbox_closed_at: undefined }));
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a pull request reopened and merged again is judged again", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("closed", NOW - 120_000);
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.ana, { clear_sessions_on_pr: "merged" }));
    expect(await w.clear()).toEqual({ cleared: 0 });
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.pr, { state: "open" }));
    await w.end("merged", NOW - 30_000);
    expect(await w.clear()).toEqual({ cleared: 1 });
  });

  test("a person turning the setting on after the end does not clear what already ended", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    await w.clear();
    // Through the writer, which dates the switch: the merge is older, so it is not one Ana asked to clear on.
    await w.t.run(async (ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged"));
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
    // Judged for good now that she asked: this end is not one she asked to clear on.
    expect(await w.stamps()).toEqual([expect.any(Number)]);
  });
});
