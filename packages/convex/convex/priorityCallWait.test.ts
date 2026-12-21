// Whether a call is still on its way to a person's priorities (ct-111490):
// the calls board's "Allocating priorities" and the /priorities live line.
// For a person the call listener is on for, it waits on their listener run
// for the call; for everyone else, on their pass's cursor; never for a call
// neither reads. Synthetic data only.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Doc, Id } from "./_generated/dataModel";
import { api } from "./_generated/api";
import { sessionVisibility } from "./lib/prioritySessionVisibility";
import { LISTEN_GRACE_MS, WAIT_OPEN, callWait } from "./priorityListener";
import { RESERVATION_TTL_MS } from "./priorityPassInputs";
import { H, world as passWorld } from "./priorityPassRun.testkit";

setDefaultTimeout(60_000);

const NO_COUNTS = { created: 0, updated: 0, merged: 0, mapped_sessions: 0 };

/**
 * The pass's world with calls on: Ana in the priority-sessions rollout, Ben
 * not (his pass read to an hour ago). `call` makes an ended call with both on
 * it, in the team session's room unless a DM, its summary landed `ago` ms ago.
 */
async function world() {
  const w = await passWorld();
  const now = Date.now();
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.acme, { features: { priorities: true, calls: true } });
    await ctx.db.patch(w.ana, { experiments: ["priority_sessions"] });
    await ctx.db.insert("priority_pass_runs", { user_id: w.ben, workspace: w.team, started_at: now - H, finished_at: now - H, status: "ok", cursor_at: now - H, model: "m", counts: NO_COUNTS });
  });
  const call = (fields: { ago?: number; dm?: boolean; summary_status?: "pending" | "done" | "failed"; title?: string } = {}) =>
    w.t.run(async (ctx: any) => {
      const landed = now - (fields.ago ?? 5 * 60_000);
      return ctx.db.insert("transcripts", {
        room_key: fields.dm ? `dm:${[String(w.ana), String(w.ben)].sort().join(":")}` : `session:${w.teamConv}`, ...(fields.dm ? { private: true } : {}),
        team_id: w.acme, started_by: w.ben, status: "ended", started_at: landed - H, ended_at: landed - 60_000, title: fields.title ?? "Weekly sync", routes: [], last_seq: 0,
        participants: [{ id: String(w.ana), name: "Ana" }, { id: String(w.ben), name: "Ben" }],
        summary_status: fields.summary_status ?? "done", ...(fields.summary_status === "pending" ? {} : { summary: "We talked.", summary_at: landed }),
      }) as Promise<Id<"transcripts">>;
    });
  const run = (transcript_id: Id<"transcripts">, status: Doc<"priority_pass_runs">["status"], listened?: { noted: string[]; started: string[] }) =>
    w.t.run((ctx: any) => ctx.db.insert("priority_pass_runs", { user_id: w.ana, workspace: w.team, started_at: now, finished_at: now, status, cursor_at: 0, model: "m", counts: NO_COUNTS, transcript_id, ...(listened ? { listened } : {}) }));
  const waitOf = (user: Id<"users">, id: Id<"transcripts">) => w.t.run(async (ctx: any) => callWait(ctx, sessionVisibility(ctx), user, await ctx.db.get(id)));
  const waiting = async (user: Id<"users">, id: Id<"transcripts">) => {
    const until = await waitOf(user, id);
    return until !== null && until > Date.now();
  };
  return { ...w, now, call, run, waitOf, waiting };
}

describe("callWait: a person the listener is on for", () => {
  test("waits while their listener run for the call is running, not once it settled", async () => {
    const w = await world();
    const c = await w.call();
    const r = await w.run(c, "running");
    expect(await w.waitOf(w.ana, c)).toBe(w.now + RESERVATION_TTL_MS);
    expect(await w.waiting(w.ana, c)).toBe(true);
    await w.t.run((ctx: any) => ctx.db.patch(r, { status: "ok" }));
    expect(await w.waiting(w.ana, c)).toBe(false);
    await w.t.run((ctx: any) => ctx.db.patch(r, { status: "error" }));
    expect(await w.waiting(w.ana, c)).toBe(false);
    await w.t.run((ctx: any) => ctx.db.patch(r, { status: "skipped" }));
    expect(await w.waiting(w.ana, c)).toBe(false);
  });

  test("a run that died partway (still running past the reservation TTL) stops waiting", async () => {
    const w = await world();
    const c = await w.call({ ago: 2 * H });
    const r = await w.run(c, "running");
    await w.t.run((ctx: any) => ctx.db.patch(r, { started_at: w.now - RESERVATION_TTL_MS - 60_000 }));
    expect(await w.waiting(w.ana, c)).toBe(false);
  });

  test("with no run yet: waits for LISTEN_GRACE_MS after the summary landed, then not", async () => {
    const w = await world();
    const fresh = await w.call({ ago: 5 * 60_000 });
    expect(await w.waiting(w.ana, fresh)).toBe(true);
    expect(await w.waitOf(w.ana, fresh)).toBeLessThan(w.now + LISTEN_GRACE_MS);
    const stale = await w.call({ ago: 2 * H });
    expect(await w.waiting(w.ana, stale)).toBe(false);
  });

  test("waits while the summary is being written; never for a failed summary", async () => {
    const w = await world();
    expect(await w.waitOf(w.ana, await w.call({ summary_status: "pending" }))).toBe(WAIT_OPEN);
    expect(await w.waitOf(w.ana, await w.call({ summary_status: "failed" }))).toBeNull();
    // A summary written again after the listener ran (a recording attached later): it will not run again.
    const again = await w.call({ summary_status: "pending" });
    await w.run(again, "ok");
    expect(await w.waitOf(w.ana, again)).toBeNull();
  });

  test("a private DM they were on waits like any call; one they were not on never does", async () => {
    const w = await world();
    const dm = await w.call({ dm: true });
    expect(await w.waiting(w.ana, dm)).toBe(true);
    expect(await w.waitOf(w.ana, await w.call({ dm: true, summary_status: "pending" }))).toBe(WAIT_OPEN);
    // Ben's pass, unlike the listener, reads only calls the whole team may read.
    expect(await w.waitOf(w.ben, dm)).toBeNull();
    const notOn = await w.call({ dm: true });
    await w.t.run((ctx: any) => ctx.db.patch(notOn, { participants: [{ id: String(w.ben), name: "Ben" }] }));
    expect(await w.waitOf(w.ana, notOn)).toBeNull();
  });
});

describe("callWait: everyone else", () => {
  test("waits on a team call whose summary landed past their pass's cursor, not on one before it, never on a DM", async () => {
    const w = await world();
    expect(await w.waitOf(w.ben, await w.call({ ago: 5 * 60_000 }))).toBe(WAIT_OPEN);
    expect(await w.waitOf(w.ben, await w.call({ ago: 2 * H }))).toBeNull();
    expect(await w.waitOf(w.ben, await w.call({ dm: true }))).toBeNull();
  });

  test("never for someone with no pass there", async () => {
    const w = await world();
    const c = await w.call();
    await w.t.run(async (ctx: any) => {
      for (const r of await ctx.db.query("priority_pass_runs").collect()) await ctx.db.delete(r._id);
    });
    expect(await w.waitOf(w.ben, c)).toBeNull();
  });
});

describe("callsWaiting", () => {
  test("by call, who it is still on its way to; nothing for a workspace the viewer does not hold", async () => {
    const w = await world();
    const listening = await w.call();
    const done = await w.call({ ago: 2 * H });
    await w.run(done, "ok");
    const ana = w.t.withIdentity({ subject: `${w.ana}|s` });
    const out = await ana.query((api as any).priorities.callsWaiting, { workspace: w.team, transcript_ids: [String(listening), String(done), "nope"] });
    expect(Object.keys(out)).toEqual([String(listening)]);
    expect(Object.keys(out[String(listening)]).sort()).toEqual([String(w.ana), String(w.ben)].sort());
    const carl = w.t.withIdentity({ subject: `${w.carl}|s` });
    expect(await carl.query((api as any).priorities.callsWaiting, { workspace: w.team, transcript_ids: [String(listening)] })).toEqual({});
  });
});

describe("callLine", () => {
  test("the viewer's newest call that feeds their priorities: listening, then what the listener did; gone past the window", async () => {
    const w = await world();
    const ana = w.t.withIdentity({ subject: `${w.ana}|s` });
    const line = () => ana.query((api as any).priorities.callLine, {});
    expect(await line()).toBeNull();

    const c = await w.call({ title: "Weekly sync" });
    // A DM after it that she was not on does not feed her priorities, so the line still names the team call.
    const notOn = await w.call({ dm: true, ago: 60_000 });
    await w.t.run((ctx: any) => ctx.db.patch(notOn, { participants: [{ id: String(w.ben), name: "Ben" }] }));
    const listening = await line();
    expect(listening.call).toMatchObject({ _id: String(c), title: "Weekly sync" });
    expect(listening.until).toBeGreaterThan(Date.now());
    expect(listening.heard).toBeNull();

    await w.run(c, "ok", { noted: ["pri-101"], started: ["pri-104"] });
    expect(await line()).toMatchObject({ until: null, heard: { noted: ["pri-101"], started: ["pri-104"] } });

    await w.t.run((ctx: any) => ctx.db.patch(c, { ended_at: w.now - 13 * H, started_at: w.now - 14 * H }));
    expect(await line()).toBeNull();
  });

  test("for someone the listener is not on for: listening while their pass has not read it, then nothing to say", async () => {
    const w = await world();
    await w.call();
    const ben = w.t.withIdentity({ subject: `${w.ben}|s` });
    const line = await ben.query((api as any).priorities.callLine, {});
    expect(line.until).toBe(WAIT_OPEN);
    expect(line.heard).toBeNull();
  });
});
