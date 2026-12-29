// The web's rename rides the generic conversation patch. A teammate who reads
// a session may name it, the bar `cast rename` holds; nothing else in the
// patch is theirs, and a person outside the team changes nothing.
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);
const api = anyApi as any;

async function seed(row: Record<string, unknown> = {}) {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const [ana, cat, out] = await Promise.all(["ana", "cat", "out"].map((n) => ctx.db.insert("users", { name: n, email: `${n}@x.co` } as any)));
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1 } as any);
    for (const u of [ana!, cat!]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    const s = await ctx.db.insert("conversations", { user_id: ana, team_id: team, title: "Before", status: "active", started_at: 1, updated_at: 1, message_count: 0, agent_type: "claude_code", session_id: "sess-1", is_private: false, team_visibility: "full", auto_shared: true, ...row } as any);
    return { ana: ana!, cat: cat!, out: out!, s };
  });
  const patch = async (who: string, fields: Record<string, unknown>) => {
    await t.withIdentity({ subject: `${who}|test` }).mutation(api.dispatch.dispatch, { action: "renameSession", args: [String(ids.s), fields.title], patches: { conversations: { [String(ids.s)]: fields } } });
    return (await t.run((ctx) => ctx.db.get(ids.s))) as any;
  };
  // An automatic title, as the owner's daemon sends one.
  const autoTitle = async (title: string) => {
    await t.withIdentity({ subject: `${ids.ana}|test` }).mutation(api.conversations.updateTitle, { conversation_id: ids.s, title });
    return (await t.run((ctx) => ctx.db.get(ids.s))) as any;
  };
  return { ...ids, patch, autoTitle };
}

test("a teammate's rename lands and sticks", async () => {
  const { cat, patch } = await seed();
  const row = await patch(String(cat), { title: "After", title_is_custom: true });
  expect([row.title, row.title_is_custom]).toEqual(["After", true]);
});

// A client that never opened the session holds only its list row, so its patch
// is the title alone.
test("a rename sent from a list row outlives the next automatic title", async () => {
  for (const who of ["cat", "ana"] as const) {
    const s = await seed();
    expect((await s.autoTitle("Automatic")).title).toBe("Automatic");
    expect((await s.patch(String(s[who]), { title: "After" })).title_is_custom).toBe(true);
    expect((await s.autoTitle("Automatic again")).title).toBe("After");
  }
});

test("a teammate's rename carries nothing else onto the owner's session", async () => {
  const { cat, patch } = await seed();
  const row = await patch(String(cat), { title: "After", inbox_dismissed_at: 5, inbox_pinned_at: 5 });
  expect(row.title).toBe("After");
  expect(row.inbox_dismissed_at).toBeUndefined();
  expect(row.inbox_pinned_at).toBeUndefined();
});

test("nobody outside the team renames it, nor a teammate once it is private", async () => {
  const open = await seed();
  expect((await open.patch(String(open.out), { title: "After" })).title).toBe("Before");
  const closed = await seed({ is_private: true, team_visibility: undefined, auto_shared: false });
  expect((await closed.patch(String(closed.cat), { title: "After" })).title).toBe("Before");
});
