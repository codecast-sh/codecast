import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { collectInboxSessionsPaginated } from "./conversations";
import { overlayViewerTriage, viewerTriageFor } from "./lib/viewerTriage";
import { ownerRowsForUser } from "./sessionOwners";
import { setClearSessionsOnPrFor } from "./prSessionClear";
import { NOW, REPO, MERGED_AT, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

describe("the close webhook asks for the clear", () => {
  async function deliver(w: Awaited<ReturnType<typeof world>>, merged: boolean, deliveryId: string) {
    const event = await w.t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: deliveryId, event_type: "pull_request", action: "closed", processed: false, created_at: NOW,
      payload: JSON.stringify({
        repository: { full_name: REPO }, sender: { login: "ana" },
        pull_request: { id: 555, number: 12, merged, merged_at: merged ? new Date(MERGED_AT).toISOString() : null, closed_at: new Date(MERGED_AT).toISOString() },
      }),
    } as any));
    return w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id: event });
  }
  const jobs = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => String(j.name).includes("prSessionClear")));

  test("a merge and a close each schedule it, and running the redelivered job changes nothing more", async () => {
    const w = await world("merged_or_closed");
    const s = await w.session(w.ids.ana);
    await w.link(s);
    expect(await deliver(w, true, "d-1")).toEqual({ success: true });
    expect(await jobs(w)).toHaveLength(1);
    // The job is scheduled, not run inline: run it as the scheduler would.
    expect(await w.clear()).toEqual({ cleared: 1 });
    // The redelivery: same close again, a person's restore in between.
    await w.t.run(async (ctx) => ctx.db.patch(s, { inbox_dismissed_at: undefined, inbox_closed_at: undefined }));
    expect(await deliver(w, true, "d-2")).toEqual({ success: true });
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a close without a merge schedules it too", async () => {
    const w = await world("merged_or_closed");
    expect(await deliver(w, false, "d-3")).toEqual({ success: true });
    expect(await jobs(w)).toHaveLength(1);
  });
});

describe("undo is the restore every close has", () => {
  const inInbox = (w: Awaited<ReturnType<typeof world>>, user: any, conv: any) => w.t.run(async (ctx) =>
    (await collectInboxSessionsPaginated(ctx, user, { paginationOpts: { numItems: 50, cursor: null } })).page.some((r: any) => String(r._id) === String(conv)));
  // What the web's restoreSession action sends: the verb, and the draft's clears as the patch (store/inboxStore.ts).
  const restore = (w: Awaited<ReturnType<typeof world>>, user: any, conv: any) =>
    w.t.withIdentity({ subject: `${user}|session` }).mutation(api.dispatch.dispatch, {
      action: "restoreSession", args: [String(conv)],
      patches: { conversations: { [String(conv)]: { inbox_dismissed_at: null, inbox_stashed_at: null, inbox_snoozed_until: null, inbox_killed_at: null } } },
    });

  test("a cleared personal session comes back into the inbox through dispatch's restore, and a redelivered close leaves it there", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await inInbox(w, w.ids.ana, s)).toBe(true);
    await w.clear();
    expect(await inInbox(w, w.ids.ana, s)).toBe(false);
    await restore(w, w.ids.ana, s);
    expect(await inInbox(w, w.ids.ana, s)).toBe(true);
    const back = await w.row(s);
    // The restore clears the dismissal; the close's marker stays beside it, inert (dispatch.close.test.ts).
    expect(back.inbox_dismissed_at ?? null).toBeNull();
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await inInbox(w, w.ids.ana, s)).toBe(true);
  });

  test("a cleared team session comes back on the owner's own row through the same restore, the other member's stays closed", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
    });
    await w.link(s);
    await w.end("merged");
    await w.clear();
    const seenBy = (user: any) => w.t.run(async (ctx) => {
      const mineRow = (await ownerRowsForUser(ctx, user, 50)).rows.find((r: any) => String(r.conversation_id) === String(s));
      const row: any = { ...(await ctx.db.get(s)) };
      overlayViewerTriage(row, mineRow?.triage);
      return !row.inbox_dismissed_at;
    });
    expect(await seenBy(w.ids.ana)).toBe(false);
    const mine = () => w.t.run(async (ctx) => viewerTriageFor(ctx, w.ids.ana, s));
    const theirs = () => w.t.run(async (ctx) => viewerTriageFor(ctx, w.ids.bo, s));
    expect((await mine()).inbox_closed_at).toBeGreaterThan(0);
    await restore(w, w.ids.ana, s);
    expect((await mine()).inbox_dismissed_at ?? null).toBeNull();
    expect((await theirs()).inbox_dismissed_at).toBeGreaterThan(0);
    // The owner's inbox row: the session with this person's own triage laid over it (stampInboxViewerFields).
    expect(await seenBy(w.ids.bo)).toBe(false);
    expect(await seenBy(w.ids.ana)).toBe(true);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect((await mine()).inbox_dismissed_at ?? null).toBeNull();
  });
});

describe("setting it", () => {
  test("writes a known mode, clears on null, refuses anything else", async () => {
    const w = await world(null);
    const mode = async () => (await w.row(w.ids.ana)).clear_sessions_on_pr;
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged"));
    expect(await mode()).toBe("merged");
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged_or_closed"));
    expect(await mode()).toBe("merged_or_closed");
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, null));
    expect(await mode()).toBeUndefined();
    await expect(w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "closed" as any))).rejects.toThrow();
  });

  test("the store's action reaches it through dispatch, for the caller's own row only", async () => {
    const w = await world(null);
    const as = (user: any) => w.t.withIdentity({ subject: `${user}|session` });
    // Bo holds a value Ana never writes, so a write that reached Bo's row would show.
    await w.t.run((ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: "merged" }));
    await as(w.ids.ana).mutation(api.dispatch.dispatch, { action: "setClearSessionsOnPr", args: ["merged_or_closed"] });
    expect((await w.row(w.ids.ana)).clear_sessions_on_pr).toBe("merged_or_closed");
    await as(w.ids.ana).mutation(api.dispatch.dispatch, { action: "setClearSessionsOnPr", args: [null] });
    expect((await w.row(w.ids.ana)).clear_sessions_on_pr).toBeUndefined();
    expect((await w.row(w.ids.bo)).clear_sessions_on_pr).toBe("merged");
    await as(w.ids.bo).mutation(api.dispatch.dispatch, { action: "setClearSessionsOnPr", args: ["merged_or_closed"] });
    expect((await w.row(w.ids.bo)).clear_sessions_on_pr).toBe("merged_or_closed");
    expect((await w.row(w.ids.ana)).clear_sessions_on_pr).toBeUndefined();
  });
});
