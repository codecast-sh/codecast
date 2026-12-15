// A private priority (prioritiesSchema private): its owner's alone inside its
// team workspace. A teammate reads nothing of it through any public read: the
// list, its page, the pin line, a session's priority chip, the history, the
// CLI. The shared world is prioritiesWorld.testkit.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { hashToken } from "./apiTokens";
import { accessStampFromDoc } from "./lib/accessKeys";
import { sessionPriorityBriefs, sessionPriorityReader } from "./lib/sessionPriority";
import { NOW, pri, rowsOf, TOKEN, world } from "./prioritiesWorld.testkit";

setDefaultTimeout(60_000);

const BEA_TOKEN = "cc_test_priorities_bea_private";

/** Everything Bea can read of pri-1, through every public read. */
async function beaSees(w: Awaited<ReturnType<typeof world>>) {
  const { t, as, bea, acme, ws, c1 } = w;
  const conv = await t.run(async (ctx) => ctx.db.get(c1));
  const history = await as(bea).query(pri.history, { workspace: ws });
  return {
    list: (await rowsOf(as(bea), { workspace: ws, all: true })).some((r: any) => r.short_id === "pri-1"),
    everyWorkspace: (await rowsOf(as(bea), { all: true })).some((r: any) => r.short_id === "pri-1"),
    show: !!(await as(bea).query(pri.show, { short_id: "pri-1" })),
    pinLine: !!(await as(bea).query(pri.pinLine, { conversation_id: c1 })),
    chip: !!(await t.run(async (ctx) => (await sessionPriorityReader(ctx, bea, acme))(conv))),
    brief: !!(await t.run(async (ctx) => sessionPriorityBriefs(ctx, bea)(conv))),
    history: JSON.stringify(history).includes("Priority pri-1"),
    cliList: ((await t.query(pri.cliList, { api_token: BEA_TOKEN, team_id: acme, all: true })).priorities ?? []).some((r: any) => r.short_id === "pri-1"),
    cliShow: !("error" in (await t.query(pri.cliShow, { api_token: BEA_TOKEN, short_id: "pri-1" }))),
  };
}

const everywhere = (on: boolean) => ({ list: on, everyWorkspace: on, show: on, pinLine: on, chip: on, brief: on, history: on, cliList: on, cliShow: on });

async function privateWorld() {
  const w = await world();
  await w.t.run(async (ctx) => {
    await ctx.db.insert("api_tokens", { user_id: w.bea, token_hash: await hashToken(BEA_TOKEN), name: "cli", created_at: NOW, last_used_at: NOW } as any);
  });
  return w;
}

describe("a private priority", () => {
  test("its owner makes it private and a teammate reads nothing of it anywhere; public again, they read it as before", async () => {
    const w = await privateWorld();
    const { as, ada, ws } = w;
    // Public, Bea reads it through every read (the owner's session on it is listed to the team).
    expect(await beaSees(w)).toEqual(everywhere(true));

    expect(await as(ada).mutation(pri.setPrivate, { short_id: "pri-1", private: true })).toMatchObject({ short_id: "pri-1", private: true });
    expect(await beaSees(w)).toEqual(everywhere(false));
    // Its owner still reads it, marked, in the same list and place.
    const own = (await rowsOf(as(ada), { workspace: ws })).find((r: any) => r.short_id === "pri-1");
    expect(own).toMatchObject({ private: true, rank: 1, workspace: ws });
    expect(await as(ada).query(pri.show, { short_id: "pri-1" })).toMatchObject({ private: true });

    expect((await as(ada).mutation(pri.setPrivate, { short_id: "pri-1", private: false })).private).toBeUndefined();
    expect(await beaSees(w)).toEqual(everywhere(true));
  });

  test("a teammate's view numbers the owner's order over what they can read, so a private #1 leaves no gap", async () => {
    const w = await privateWorld();
    await w.as(w.ada).mutation(pri.setPrivate, { short_id: "pri-1", private: true });
    const rows = await rowsOf(w.as(w.bea), { workspace: w.ws });
    expect(rows.filter((r: any) => r.status === "active").map((r: any) => [r.short_id, r.rank])).toEqual([["pri-2", 1], ["pri-3", 2]]);
  });

  test("only its owner sets it, on the web and the CLI", async () => {
    const w = await privateWorld();
    await expect(w.as(w.bea).mutation(pri.setPrivate, { short_id: "pri-2", private: true })).rejects.toThrow(/only they can change it/);
    expect(await w.t.mutation(pri.cliSetPrivate, { api_token: BEA_TOKEN, short_id: "pri-2", private: true })).toMatchObject({ error: expect.stringMatching(/only they can change it/) });
    expect(await w.t.mutation(pri.cliSetPrivate, { api_token: TOKEN, short_id: "pri-2", private: true })).toMatchObject({ short_id: "pri-2", private: true });
  });

  test("a call it was pulled from opens it to the call's people only while it is public", async () => {
    const w = await privateWorld();
    const { t, as, ada, bea, acme, p1 } = w;
    await t.run(async (ctx) => {
      await ctx.db.patch(acme, { features: { priorities: true, calls: true } } as any);
      const call = await ctx.db.insert("transcripts", {
        room_key: `dm:${ada}:${bea}`, team_id: acme, started_by: ada, status: "ended", started_at: NOW - 3_600_000, ended_at: NOW - 60_000, short_id: "cl-1",
        title: "1:1", routes: [], last_seq: 0, summary_status: "done", private: true, participants: [{ id: String(ada), name: "Ada" }, { id: String(bea), name: "Bea" }],
      } as any);
      // As created there, from a call Bea was on: its words hold nothing from Ada's sessions. No session of it is listed to the team.
      await ctx.db.patch(p1, { from_call: call, written_at: 0, pass_at: undefined });
      for (const c of await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", p1)).collect()) await ctx.db.patch(c._id, { priority_id: undefined });
    });
    const sees = async () => !!(await as(bea).query(pri.show, { short_id: "pri-1" }));
    expect(await sees()).toBe(true);
    await as(ada).mutation(pri.setPrivate, { short_id: "pri-1", private: true });
    expect(await sees()).toBe(false);
  });

  test("merging a private priority into a public one makes the survivor private", async () => {
    const w = await privateWorld();
    const { as, ada } = w;
    await as(ada).mutation(pri.setPrivate, { short_id: "pri-1", private: true });
    expect(await as(ada).mutation(pri.merge, { short_id: "pri-1", into: "pri-2" })).toMatchObject({ short_id: "pri-2", private: true });
    expect((await rowsOf(as(w.bea), { workspace: w.ws })).map((r: any) => r.short_id)).not.toContain("pri-2");
  });

  test("its access stamp is its owner's alone, though it stays filed under its team's key", () => {
    const row = { user_id: "u1", workspace: "team:t1" };
    expect(accessStampFromDoc("priorities", row)).toEqual({ access_owner: "u1", access_key: "team:t1" });
    expect(accessStampFromDoc("priorities", { ...row, private: true })).toEqual({ access_owner: "u1" });
    expect(accessStampFromDoc("priorities", { ...row, private: false })).toEqual({ access_owner: "u1", access_key: "team:t1" });
  });
});
