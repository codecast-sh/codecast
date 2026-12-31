import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const teamScope = (w: World) => `team:${w.ids.team}`;
/** Every pending row of the sync outbox delivered to the log, as its scheduled drains do. */
const deliver = async (w: World) => {
  for (let i = 0; i < 50; i++) {
    const pending = await w.t.run(async (ctx) => (await ctx.db.query("sync_outbox").collect()).find((r) => r.pending)?._id);
    if (!pending) return;
    await w.t.mutation(internal.syncOutbox.drain, { id: pending });
  }
  throw new Error("the outbox did not drain");
};
const range = async (w: World, who: Who, scope_key: string, from: number) => {
  await deliver(w);
  const page: any = await w.as(who).query(api.syncLog.getRange, { scope_key, from, cargo: true });
  return { ...page, note: page.actions.filter((a: any) => a.entity_id === String(w.ids.note)) };
};
// The world's rows are written raw, so the note first enters the logs with an edit.
const rename = (w: World, title: string) => w.post("owner", "/cli/docs/update", { id: w.ids.note, title });

describe("other members' clients", () => {
  test("the sync log deletes the row in the team's scope, for a client that is there and for one that comes back later", async () => {
    const w = await world();
    await rename(w, "Harbor note, first");
    const start = await range(w, "member", teamScope(w), 0);
    expect(start.note).toMatchObject([{ op: "upsert" }]);
    await w.limit("owner", w.ids.note);
    const live = await range(w, "member", teamScope(w), start.nextFrom);
    expect(live.note).toMatchObject([{ op: "delete" }]);
    expect(live.note[0].patch).toBeUndefined();

    // Whatever is written while it is limited goes to the owner's scope alone.
    await rename(w, `Harbor ${SECRET}`);
    await w.post("owner", "/cli/docs/update", { id: w.ids.note, labels: [SECRET] });
    expect((await range(w, "member", teamScope(w), live.nextFrom)).note).toEqual([]);
    const late = await range(w, "member", teamScope(w), 0);
    expect(late.note).toMatchObject([{ op: "delete" }]);
    expect(JSON.stringify(late.actions)).not.toContain(SECRET);
    const stored = await w.t.run(async (ctx) => (await ctx.db.query("sync_actions").collect()).filter((a: any) => a.scope_key === teamScope(w) && a.entity_id === String(w.ids.note)));
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    expect(JSON.stringify(await range(w, "owner", `user:${w.ids.owner}`, 0))).toContain(SECRET);
  });

  test("an edit still on its way to the team when the limit lands is not delivered to it", async () => {
    const w = await world();
    await rename(w, `Harbor ${SECRET}`);
    await w.limit("owner", w.ids.note);
    const page = await range(w, "member", teamScope(w), 0);
    expect(page.note).toMatchObject([{ op: "delete" }]);
    expect(JSON.stringify(page.actions)).not.toContain(SECRET);
  });

  test("opened again, the row comes back to the team's scope whole, without the limit's own field", async () => {
    const w = await world();
    await rename(w, "Harbor note, first");
    await w.limit("owner", w.ids.note);
    const gone = await range(w, "member", teamScope(w), 0);
    await w.limit("owner", w.ids.note, { off: true });
    for (const from of [0, gone.nextFrom]) {
      const back = await range(w, "member", teamScope(w), from);
      expect(back.note).toMatchObject([{ op: "upsert" }]);
      expect(back.note[0].patch?.owner_limit).toBeUndefined();
      expect(back.note[0].partial || back.note[0].patch?.title === "Harbor note, first").toBeTruthy();
    }
    expect(((await w.as("member").query(api.docs.webGetByIds, { ids: [w.ids.note] })) as any).docs).toHaveLength(1);
  });

  test("the old change log names the doc to the team, and the fetch it sets off returns nothing, so the client drops it", async () => {
    const w = await world();
    await rename(w, "Harbor note, first");
    const since = Date.now() - 1;
    await w.limit("owner", w.ids.note);
    const feed: any = await w.as("member").query(api.changeFeed.getChangesSince, { since });
    expect(feed.changes.map((c: any) => c.entity_id ?? c.id)).toContain(String(w.ids.note));
    expect(JSON.stringify(feed)).not.toContain("Harbor");
    expect(((await w.as("member").query(api.docs.webGetByIds, { ids: [w.ids.note] })) as any).docs).toEqual([]);
    await w.limit("owner", w.ids.note, { off: true });
    expect(((await w.as("member").query(api.docs.webGetByIds, { ids: [w.ids.note] })) as any).docs).toHaveLength(1);
  });

  test("a brief's session line reaches readers of the session replaced", async () => {
    const w = await world();
    await w.limit("owner", w.ids.brief);
    await deliver(w);
    const all = await w.t.run(async (ctx) => (await ctx.db.query("sync_actions").collect()).filter((a: any) => a.entity_id === String(w.ids.standing)));
    expect(all.length).toBeGreaterThan(0);
    expect(JSON.stringify(all)).not.toContain(SECRET);
  });
});
