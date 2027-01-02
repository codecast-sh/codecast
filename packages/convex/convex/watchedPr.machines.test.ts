// A person may watch a pull request from several machines (lib/watchedMachines), and a machine whose gh cannot read it
// has something to mend (devices.gh_watch). What each says, what the card makes of them, what is written and who reads it.
import { afterEach, describe, expect, test, setSystemTime } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { api } from "./_generated/api";
import { LOOK_REFRESH_MS, LOOK_STALE_MS } from "@codecast/shared/contracts/watchedPr";
import { REPO, read, world } from "./watchedPr.testkit";

afterEach(() => setSystemTime());

const card = async (w: Awaited<ReturnType<typeof world>>) => (await w.t.run((ctx: any) => ctx.db.get(w.ids.ada.conversation))).pr_status;
const problem = (w: Awaited<ReturnType<typeof world>>, what: string, device?: string) => w.look("ada", { read: undefined, notes: undefined, problem: what }, device);
const clean = (w: Awaited<ReturnType<typeof world>>, device?: string) => w.look("ada", {}, device);
const gh = async (w: Awaited<ReturnType<typeof world>>, name: "laptop" | "desktop" = "laptop") => (await w.device("ada", name)).gh_watch;

describe("what the card says of several machines", () => {
  test("a machine on its own shows its problem at once, and which machine it is", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "signed_out", w.machine("ada"));
    expect((await w.row("ada")).problem).toBe("signed_out");
    expect((await card(w)).watch).toMatchObject({ problem: "signed_out", device_id: w.machine("ada") });
  });

  test("a problem from machine A is not the card's while machine B looked cleanly lately, A signed out first and B clean later", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "signed_out", w.machine("ada", "laptop"));
    expect((await w.row("ada")).problem).toBe("signed_out");
    await clean(w, w.machine("ada", "desktop"));
    expect((await w.row("ada")).problem).toBeUndefined();
    expect((await card(w)).watch.problem).toBeUndefined();
    expect((await card(w)).watch.device_id).toBeUndefined();
  });

  test("B clean first and A's problem later: the card stays as it was, and A's problem is kept for when B goes quiet", async () => {
    const w = await world();
    await w.on("ada");
    await clean(w, w.machine("ada", "desktop"));
    await problem(w, "signed_out", w.machine("ada", "laptop"));
    expect((await w.row("ada")).problem).toBeUndefined();
    expect((await w.row("ada")).machines.find((m: any) => m.device_id === w.machine("ada", "laptop")).problem).toBe("signed_out");
    // Half an hour on, B has not looked and A says it again: the problem is the card's.
    const id = (await w.row("ada"))._id;
    await w.t.run(async (ctx: any) => { const r = await ctx.db.get(id); await ctx.db.patch(id, { machines: r.machines.map((m: any) => m.problem ? m : { ...m, at: Date.now() - LOOK_STALE_MS - 1000 }) }); });
    await problem(w, "signed_out", w.machine("ada", "laptop"));
    expect((await card(w)).watch).toMatchObject({ problem: "signed_out", device_id: w.machine("ada", "laptop") });
  });

  test("a report from an older cli names no machine: the problem still shows, with no machine to lead to", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "no_access");
    expect((await card(w)).watch).toEqual({ looked_at: expect.any(Number), problem: "no_access", problem_at: expect.any(Number) });
  });

  test("a machine id that is another person's, or no machine at all, is ignored", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "signed_out", w.machine("bo"));
    expect((await w.row("ada")).machines.map((m: any) => m.device_id)).toEqual([""]);
    expect((await card(w)).watch.device_id).toBeUndefined();
    expect(await w.t.run((ctx: any) => ctx.db.query("devices").collect().then((all: any[]) => all.filter((d) => d.gh_watch)))).toEqual([]);
    await problem(w, "signed_out", "no-such-machine");
    expect((await w.row("ada")).machines.map((m: any) => m.device_id)).toEqual([""]);
  });

  test("a watched line that needs the person leads the card over a pull request that is red", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("ada", { number: 8, read: read({ checks: [{ name: "build", status: "completed", conclusion: "failure", updated_at: 2_000 }] }) });
    expect((await card(w)).number).toBe(8);
    const rows = await w.rows();
    await w.looks("ada", [{ id: rows.find((r: any) => r.number === 7)._id, read_at: 6_000, problem: "signed_out" }], w.machine("ada"));
    expect((await card(w)).number).toBe(7);
    // Rate limited is no one's to mend: the red one keeps the chip.
    await w.looks("ada", [{ id: rows.find((r: any) => r.number === 7)._id, read_at: 7_000, problem: "rate_limited" }], w.machine("ada"));
    expect((await card(w)).number).toBe(8);
  });
});

describe("what a machine says of its gh", () => {
  test("signed out writes it once, and the same report again writes nothing", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "signed_out", w.machine("ada"));
    expect(await gh(w)).toMatchObject({ problem: "signed_out" });
    // Mark the write, then report again: what was written stays as it was.
    const marked = Date.now() - 60_000;
    const id = (await w.device("ada"))._id;
    await w.t.run(async (ctx: any) => ctx.db.patch(id, { gh_watch: { problem: "signed_out", at: marked } }));
    await problem(w, "signed_out", w.machine("ada"));
    expect((await gh(w)).at).toBe(marked);
    // Once in a while while it lasts, so a machine that stops polling does not stay signed out for good.
    await w.t.run(async (ctx: any) => ctx.db.patch(id, { gh_watch: { problem: "signed_out", at: Date.now() - LOOK_REFRESH_MS - 1000 } }));
    await problem(w, "signed_out", w.machine("ada"));
    expect(Date.now() - (await gh(w)).at).toBeLessThan(5_000);
  });

  test("the next clean look clears it, and the other machine's is not touched", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "signed_out", w.machine("ada", "laptop"));
    await problem(w, "signed_out", w.machine("ada", "desktop"));
    await clean(w, w.machine("ada", "laptop"));
    expect(await gh(w, "laptop")).toBeUndefined();
    expect(await gh(w, "desktop")).toMatchObject({ problem: "signed_out" });
  });

  test("no access names the repositories, and a clean look of one of them lifts it", async () => {
    const w = await world();
    await w.on("ada");
    await w.on("ada", { number: 8, repository: "acme/private" });
    const rows = await w.rows();
    const seven = rows.find((r: any) => r.number === 7)._id;
    const eight = rows.find((r: any) => r.number === 8)._id;
    await w.looks("ada", [{ id: seven, read_at: 6_000, problem: "no_access" }, { id: eight, read_at: 6_000, problem: "no_access" }], w.machine("ada"));
    expect(await gh(w)).toMatchObject({ problem: "no_access", repos: [REPO, "acme/private"].sort() });
    await w.looks("ada", [{ id: seven, read_at: 7_000, read: read(), notes: [] }], w.machine("ada"));
    expect((await gh(w)).repos).toEqual(["acme/private"]);
  });

  test("a rate limit or a pull request gh cannot find says nothing of who gh is", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "rate_limited", w.machine("ada"));
    await problem(w, "not_found", w.machine("ada"));
    expect(await gh(w)).toBeUndefined();
  });

  test("with nothing left to watch there is nothing to mend", async () => {
    const w = await world();
    await w.on("ada");
    await problem(w, "signed_out", w.machine("ada"));
    await w.t.mutation(api.prShepherd.watch, { ...w.who("ada"), action: "off", repository: REPO, number: 7 } as any);
    await w.looks("ada", [], w.machine("ada"));
    expect(await gh(w)).toBeUndefined();
  });
});

describe("how often anything is written", () => {
  test("an idle machine that reads well writes its row about every ten minutes and its device never", async () => {
    const w = await world();
    await w.on("ada");
    const start = Date.now();
    let applied = 0;
    // The machine reports a quiet pull request once every 9 minutes (watchedPrPoll HEARTBEAT_MS).
    for (let minute = 9; minute <= 60; minute += 9) {
      setSystemTime(new Date(start + minute * 60_000));
      const out = await clean(w, w.machine("ada"));
      if (out.results[0].result === "applied") applied += 1;
    }
    expect(applied).toBeLessThanOrEqual(6);
    expect(await gh(w)).toBeUndefined();
  });

  test("while a problem lasts the device, the row and the card are each written about every ten minutes at most, and never sooner than a change", async () => {
    const w = await world();
    await w.on("ada");
    const start = Date.now();
    const seen = new Set<number>();
    const results: string[] = [];
    for (let minute = 0; minute <= 60; minute += 9) {
      setSystemTime(new Date(start + minute * 60_000));
      results.push((await problem(w, "signed_out", w.machine("ada"))).results[0].result);
      seen.add((await gh(w)).at);
    }
    // The first look wrote the row. The card reads a problem nobody repeated for half an hour as a machine gone off, so it is
    // said again, but at most every ten minutes: the reports between (every nine) change nothing.
    expect(results[0]).toBe("applied");
    expect(results.slice(1).filter((r) => r === "applied").length).toBeGreaterThanOrEqual(2);
    expect(results.filter((r) => r === "applied").length).toBeLessThanOrEqual(6);
    expect(results[1]).toBe("unchanged");
    expect(seen.size).toBeLessThanOrEqual(6);
  });
});

describe("who reads it", () => {
  test("a teammate sees neither the state nor a repository name, in any list of machines that names a teammate's", async () => {
    const w = await world();
    await w.on("ada", { repository: "acme/private-plans" });
    await problem(w, "no_access", w.machine("ada"));
    expect(await gh(w)).toMatchObject({ problem: "no_access" });
    // Bo is on a team with Ada, and Ada has opened her laptop to it.
    await w.t.run(async (ctx: any) => {
      const team = await ctx.db.insert("teams", { name: "Acme", invite_code: "ACME1234", created_at: 1 });
      for (const p of ["ada", "bo"] as const) await ctx.db.insert("team_memberships", { user_id: w.ids[p].user_id, team_id: team, role: "member", joined_at: 1 });
      await ctx.db.insert("device_shares", { user_id: w.ids.ada.user_id, device_id: "ada-laptop", team_id: team, shared_at: 1 });
    });
    const boxes = await w.t.query(api.devices.listAgentBoxes, w.who("bo") as any);
    expect(boxes.map((b: any) => b.device_id)).toContain("ada-laptop");
    const bos = JSON.stringify([boxes, await w.t.query(api.devices.listDevices, w.who("bo") as any)]);
    expect(bos).not.toContain("gh_watch");
    expect(bos).not.toContain("private-plans");
    // The owner reads it.
    const own = await w.t.query(api.devices.listDevices, w.who("ada") as any);
    expect(own.find((d: any) => d.device_id === "ada-laptop").gh_watch).toMatchObject({ problem: "no_access", repos: ["acme/private-plans"] });
  });

  test("only the writer, the owner's list, the validator and the schema name the field", () => {
    const here = join(import.meta.dir);
    const files = readdirSync(here, { recursive: true, encoding: "utf8" }).filter((f) => /\.ts$/.test(f) && !/\.test\.ts$|\.testkit\.ts$|^_generated/.test(f));
    const naming = files.filter((f) => readFileSync(join(here, f), "utf8").includes("gh_watch")).sort();
    expect(naming).toEqual(["devices.ts", "lib/watchedPrCommands.ts", "lib/watchedPrValidators.ts", "schema.ts"]);
  });
});
