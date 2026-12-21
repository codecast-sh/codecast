// Kaneo stamps no update time, so the engine's "is this event newer than our
// last push" gate (S3) cannot judge a read. The adapter keeps what Kaneo held
// the last time we looked, per synced field (`external.seen`), and a remote
// value applies only when Kaneo's value moved off it. These run the real
// write path (applyRemote, stampPushed) with Kaneo's own normalizer.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { normalizeKaneoTask, seenHash as hash, type KaneoContext } from "./lib/issueProviders/kaneoMapping";
import { task as kaneoTask, COLUMNS } from "./lib/issueProviders/kaneo.testkit";

const NOW = Date.parse("2026-10-13T12:00:00Z");
const CTX: KaneoContext = { projectId: "proj_k1", projectSlug: "KAN", workspaceId: "ws_1", columns: COLUMNS, memberEmails: new Map() };
const read = (over: Record<string, any> = {}, at = NOW) => normalizeKaneoTask(kaneoTask(over), { ...CTX, now: at });

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: NOW, invite_code: "acme" } as any);
    const user = await ctx.db.insert("users", { name: "Ana", email: "ana@acme.dev", active_team_id: team } as any);
    await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: NOW - 1, visibility: "full" } as any);
    const project = await ctx.db.insert("projects", { user_id: user, team_id: team, workspace: `team:${team}`, short_id: "pj-1", title: "Kanban", status: "active" } as any);
    const source = await ctx.db.insert("issue_sync_sources", {
      provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", name: "Kanban",
      project_id: project, user_id: user, team_id: team, workspace: `team:${team}`, status: "active",
      auto_spawn: false, push_new_tasks: false, created_at: NOW, updated_at: NOW,
    } as any);
    return { team, user, project, source };
  });
  const apply = (issue: any, extra: Record<string, any> = {}) => t.mutation(internal.issueSync.applyRemote, { source_id: ids.source, issue, ...extra });
  const row = async () => (await t.run(async (ctx) => await ctx.db.query("tasks").collect()))[0];
  /** A person's edit in codecast, then our push of it landing: what pushTask + stampPushed leave behind. */
  const edit = (patch: Record<string, any>) => t.run(async (ctx) => { const r = (await ctx.db.query("tasks").collect())[0]; await ctx.db.patch(r._id, patch); });
  /** What a push carries from when it began: the read marks as they stand. */
  const built = async () => ({ marks: { ...((await row()).external.read_n ?? {}) } as Record<string, number> });
  const pushed = async (fields: string[], seen: Record<string, string>, b?: { marks: Record<string, number> }) => {
    const r = await row();
    await t.mutation(internal.issueSync.stampPushed, { task_id: r._id, fields, seen, ...(b ? { built: b } : {}) } as any);
  };
  const feed = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => String(f.name).includes("externalEvents:record")).length);
  return { t, ids, apply, row, edit, pushed, built, feed };
}

describe("a read of Kaneo against what we last saw there", () => {
  test("the first read stores what Kaneo held, per synced field", async () => {
    const w = await world();
    await w.apply(read());
    const external = (await w.row()).external;
    expect(Object.keys(external.seen).sort()).toEqual(["assignee", "description", "priority", "status", "title"]);
    expect(external.seen.status).toBe("to-do");
    expect(JSON.stringify(external.seen)).not.toContain("Fix the sync");
  });

  test("a real remote change still applies, over a local value that differs", async () => {
    const w = await world();
    await w.apply(read());
    await w.edit({ title: "Local rename" });
    await w.apply(read({ title: "Renamed on Kaneo" }));
    expect((await w.row()).title).toBe("Renamed on Kaneo");
  });

  test("a read that finds Kaneo unchanged leaves a local edit that never reached it", async () => {
    // The push failed (a 429 is not retried) or the status had no column to go to.
    const w = await world();
    await w.apply(read());
    await w.edit({ title: "Local only", priority: "low" });
    await w.apply(read({}, NOW + 900_000));
    const task = await w.row();
    expect(task.title).toBe("Local only");
    expect(task.priority).toBe("low");
  });

  test("the echo of our own push, read after a newer edit of the same field, does not revert it", async () => {
    const w = await world();
    await w.apply(read());
    // B is edited and pushed. Before the echo arrives the person edits again to C.
    await w.edit({ title: "B" });
    await w.pushed(["title"], { title: hash("B") });
    await w.edit({ title: "C" });
    await w.apply(read({ title: "B" }, NOW + 5_000));
    expect((await w.row()).title).toBe("C");
  });

  test("a push records what it wrote, so its own echo changes nothing and fires nothing", async () => {
    const w = await world();
    await w.apply(read());
    await w.edit({ title: "B", status: "in_progress" });
    await w.pushed(["title", "status"], { title: hash("B"), status: "in-progress" });
    const before = await w.feed();
    const res = await w.apply(read({ title: "B", status: "in-progress" }, NOW + 5_000));
    expect(res.changed).toEqual([]);
    expect(res.comments).toBe(0);
    expect(await w.feed()).toBe(before);
  });

  test("a read that changes only what we last saw is still stored", async () => {
    // Kaneo's value moved onto what the task already holds: nothing to apply, but the record must follow.
    const w = await world();
    await w.apply(read());
    await w.edit({ title: "Same on both" });
    const res = await w.apply(read({ title: "Same on both" }, NOW + 900_000));
    expect(res.changed).toEqual([]);
    expect((await w.row()).external.seen.title).toBe(hash("Same on both"));
  });

  test("an event kind is never forced on a read: a reconcile that moved nothing is no event", async () => {
    const w = await world();
    await w.apply(read());
    const before = await w.feed();
    await w.apply(read({}, NOW + 900_000));
    await w.apply(read({}, NOW + 1_800_000));
    expect(await w.feed()).toBe(before);
  });

  test("a read taken before our push cannot move what we last saw: a card dragged back later still applies", async () => {
    // A pull fixes its clock before the board fetch, which can take minutes.
    const w = await world();
    await w.apply(read());
    await w.edit({ status: "in_progress" });
    await w.pushed(["status"], { status: "in-progress" });
    const stale = await w.apply(read({}, NOW + 1_000));
    expect(stale.changed).not.toContain("status");
    expect((await w.row()).status).toBe("in_progress");
    expect((await w.row()).external.seen.status).toBe("in-progress");
    // Someone drags the card back to the column the stale read showed.
    await w.apply(read({}, Date.now() + 60_000));
    expect((await w.row()).status).toBe("open");
  });

  test("a stale read, then a local edit whose push fails: the next reconcile keeps the local value", async () => {
    const w = await world();
    await w.apply(read({ title: "A" }));
    await w.edit({ title: "B" });
    await w.pushed(["title"], { title: hash("B") });
    await w.apply(read({ title: "A" }, NOW + 1_000));
    await w.edit({ title: "C" });
    await w.apply(read({ title: "B" }, Date.now() + 60_000));
    expect((await w.row()).title).toBe("C");
  });

  test("a field this read could judge still advances while a stale one in the same read does not", async () => {
    const w = await world();
    await w.apply(read());
    await w.edit({ title: "B" });
    await w.pushed(["title"], { title: hash("B") });
    await w.apply(read({ title: "A", priority: "high" }, NOW + 1_000));
    const seen = (await w.row()).external.seen;
    expect(seen.title).toBe(hash("B"));
    expect(seen.priority).toBe("high");
  });

  test("a read applied while a push is in flight does not let the push's record cover a value it never wrote", async () => {
    // Kaneo goes K to R, the pull fetches R, the person edits L, the push sends L, the pull's R lands
    // before the push is stamped, and then the stamp arrives claiming Kaneo holds L.
    const w = await world();
    await w.apply(read({ title: "K" }));
    await w.edit({ title: "L" });
    const b1 = await w.built();
    await w.apply(read({ title: "R" }, NOW + 5_000));
    expect((await w.row()).title).toBe("R");
    await w.pushed(["title"], { title: hash("L") }, b1);
    expect((await w.row()).external.seen.title).toBe(hash("R"));
    // Kaneo holds L, which is not what was seen: the next read brings it home.
    await w.apply(read({ title: "L" }, Date.now() + 60_000));
    expect((await w.row()).title).toBe("L");
  });

  test("a second edit while the first push is in flight: the first push's stamp still records it, and its echo changes nothing", async () => {
    const w = await world();
    await w.apply(read({ title: "K" }));
    await w.edit({ title: "B" });
    const b1 = await w.built();
    await w.edit({ title: "C" });
    await w.pushed(["title"], { title: hash("B") }, b1);
    expect((await w.row()).external.seen.title).toBe(hash("B"));
    const before = await w.feed();
    const echo = await w.apply(read({ title: "B" }, Date.now() + 5_000));
    expect(echo.changed).toEqual([]);
    expect((await w.row()).title).toBe("C");
    expect(await w.feed()).toBe(before);
  });

  test("the echo of a push, read after a newer edit, whether the stamp came before that edit or after it", async () => {
    for (const stampAfterEdit of [false, true]) {
      const w = await world();
      await w.apply(read());
      await w.edit({ title: "B" });
      const b1 = await w.built();
      if (!stampAfterEdit) await w.pushed(["title"], { title: hash("B") }, b1);
      await w.edit({ title: "C" });
      if (stampAfterEdit) await w.pushed(["title"], { title: hash("B") }, b1);
      await w.apply(read({ title: "B" }, Date.now() + 5_000));
      expect((await w.row()).title).toBe("C");
    }
  });

  test("every synced field: the push's record survives a newer local edit, and a read that moved the record in between wins", async () => {
    const fields: Array<{ field: string; first: any; second: any; seen: string }> = [
      { field: "title", first: "B", second: "C", seen: hash("B") },
      { field: "description", first: "first body", second: "second body", seen: hash("first body") },
      { field: "status", first: "in_progress", second: "done", seen: "in-progress" },
      { field: "priority", first: "low", second: "urgent", seen: "low" },
      { field: "assignee", first: String("u1"), second: String("u2"), seen: "u_ada" },
    ];
    for (const f of fields) {
      const w = await world();
      await w.apply(read());
      await w.edit({ [f.field]: f.first });
      const b1 = await w.built();
      await w.edit({ [f.field]: f.second });
      await w.pushed([f.field], { [f.field]: f.seen }, b1);
      expect((await w.row()).external.seen[f.field]).toBe(f.seen);
      // The same push, but a read moved this field's record while it was in flight: nothing is recorded over it.
      const raced = await world();
      await raced.apply(read());
      await raced.edit({ [f.field]: f.first });
      const builtRaced = await raced.built();
      // A read moves the record of this field and its read mark while the push is in flight.
      await raced.t.run(async (ctx) => {
        const r = (await ctx.db.query("tasks").collect())[0] as any;
        await ctx.db.patch(r._id, { external: { ...r.external, seen: { ...r.external.seen, [f.field]: "moved-by-a-read" }, read_n: { ...r.external.read_n, [f.field]: (r.external.read_n?.[f.field] ?? 0) + 1 } } });
      });
      await raced.pushed([f.field], { [f.field]: f.seen }, builtRaced);
      expect((await raced.row()).external.seen[f.field]).toBe("moved-by-a-read");
    }
  });

  test("a push built against the record as it stands records what it wrote, as before", async () => {
    const w = await world();
    await w.apply(read());
    await w.edit({ title: "B", status: "in_progress" });
    await w.pushed(["title", "status"], { title: hash("B"), status: "in-progress" }, await w.built());
    const seen = (await w.row()).external.seen;
    expect(seen.title).toBe(hash("B"));
    expect(seen.status).toBe("in-progress");
  });

  test("a stamp never moves the read mark, and a read moves it only when it changes what was seen", async () => {
    const w = await world();
    await w.apply(read({ title: "A" }));
    const mark = async () => (await w.row()).external.read_n?.title;
    const first = await mark();
    await w.edit({ title: "B" });
    await w.pushed(["title"], { title: hash("B") }, await w.built());
    expect(await mark()).toBe(first);
    // The echo of that push confirms what the stamp recorded: not a change.
    await w.apply(read({ title: "B" }, Date.now() + 5_000));
    expect(await mark()).toBe(first);
    await w.apply(read({ title: "Z" }, Date.now() + 10_000));
    expect(await mark()).toBe(first! + 1);
  });

  test("a task stored before the marks existed reads as no read since, and records a push as it did", async () => {
    const w = await world();
    await w.apply(read({ title: "A" }));
    await w.t.run(async (ctx) => {
      const r = (await ctx.db.query("tasks").collect())[0] as any;
      const { read_n: _r, ...old } = r.external;
      await ctx.db.replace(r._id, { ...r, external: old });
    });
    await w.edit({ title: "B" });
    await w.pushed(["title"], { title: hash("B") }, { marks: {} });
    expect((await w.row()).external.seen.title).toBe(hash("B"));
    await w.pushed(["title"], { title: hash("C") });
    expect((await w.row()).external.seen.title).toBe(hash("C"));
  });
});
