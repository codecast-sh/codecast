import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { DAY, NOW, holdClock, world } from "./prioritiesWorld.testkit";

holdClock();

// A priority's pushes to main and the deploys that carried them (priorityShips.forPriority), read end to end from
// the tables. Synthetic data only.

const ships = (api as any).priorityShips.forPriority;
const REPO = "acme/app";
const MIN = 60_000;
const file = (filename: string) => ({ filename, status: "modified", additions: 1, deletions: 0, changes: 1 });

async function shipsWorld() {
  const w = await world();
  const P1 = NOW - 3 * DAY;
  await w.t.run(async (ctx) => {
    for (const name of ["web", "api"]) {
      await ctx.db.insert("deploy_targets", { workspace: w.ws, team_id: w.acme, repository: REPO, name, runs: "push", policy: "auto", paths: [`${name}/**`], root: "/repo", publisher_user_id: w.ada, published_at: NOW, updated_at: NOW } as any);
    }
    let n = 0;
    const commit = (conversation_id: any, repository: string, main_at: number, main_push: string, message: string, files: string[]) => ctx.db.insert("commits", {
      conversation_id, sha: `${(++n).toString(16).padStart(4, "0")}`.repeat(10), message, author_name: "Ada", author_email: "a@x", timestamp: main_at,
      files_changed: files.length, insertions: 1, deletions: 0, repository, main_at, main_push, files: files.map(file),
    } as any);
    // One push of two commits reaching web and api, three days ago.
    await commit(w.c1, REPO, P1, "p1", "Add the checkout page\n\nbody", ["web/a.tsx"]);
    await commit(w.c1, REPO, P1 + 1, "p1", "Serve the checkout api", ["api/b.ts"]);
    // A push of docs alone: no target ships it.
    await commit(w.c1, REPO, NOW - 60 * MIN, "p2", "Write the docs", ["docs/x.md"]);
    // A push to web that no deploy has taken yet.
    await commit(w.c1, REPO, NOW - 10 * MIN, "p3", "Tighten the header", ["web/h.tsx"]);
    // A push to a repository with no deploy targets: on main.
    await commit(w.c1, "acme/scripts", NOW - 2 * DAY, "p4", "Add a cleanup script", ["clean.sh"]);
    // The private session's push: its owner sees it, a teammate does not.
    await commit(w.c3, REPO, NOW - 2 * DAY - MIN, "p5", "Private change", ["web/p.tsx"]);

    let dp = 0;
    const deploy = (target: string, created_at: number, cut_at: number) => ctx.db.insert("deploys", {
      short_id: `dp-${++dp}`, workspace: w.ws, team_id: w.acme, target, repository: REPO, status: "live", trigger: "schedule", source: "codecast",
      event_ids: [], carries: [], created_at, updated_at: created_at, live_at: created_at + MIN, cut_at, ...(target === "api" ? { version: "1.2.3" } : {}),
    } as any);
    // A web deploy cut before the push, then the one that carried it, then 25 more: the carrier is older than the newest window.
    await deploy("web", P1 - 20 * MIN, P1 - 30 * MIN); // dp-1
    await deploy("web", P1 + 5 * MIN, P1 + 1); // dp-2
    await deploy("api", P1 + 6 * MIN, P1 + 1); // dp-3
    for (let i = 0; i < 25; i++) await deploy("web", NOW - DAY + i * MIN, NOW - DAY + i * MIN);
  });
  return { ...w, P1 };
}

describe("a priority's pushes and the deploys that carried them", () => {
  test("one line per push, newest first, each with where it went; a push no target ships is left out", async () => {
    const w = await shipsWorld();
    const out = await w.as(w.ada).query(ships, { short_id: "pri-1" });
    expect(out.cut).toBe(false);
    expect(out.ships.map((s: any) => [s.subject, s.commits, s.repository, s.session.short_id])).toEqual([
      ["Tighten the header", 1, REPO, "jx7one1"],
      ["Add a cleanup script", 1, "acme/scripts", "jx7one1"],
      ["Private change", 1, REPO, "jx7pvt3"],
      ["Add the checkout page", 2, REPO, "jx7one1"],
    ]);
    const [header, script, , checkout] = out.ships;
    expect(header.targets).toEqual([{ target: "web", state: "waiting", deploy: null }]);
    expect(script.targets).toEqual([]);
    // The first live deploy that held it, read from its place on main, though 25 newer ones hold it too.
    expect(checkout.at).toBe(w.P1 + 1);
    expect(checkout.targets).toEqual([
      { target: "api", state: "live", deploy: { short_id: "dp-3", at: w.P1 + 7 * MIN, version: "1.2.3" } },
      { target: "web", state: "live", deploy: { short_id: "dp-2", at: w.P1 + 6 * MIN } },
    ]);
  });

  test("a teammate sees only the pushes of sessions listed to them", async () => {
    const w = await shipsWorld();
    const out = await w.as(w.bea).query(ships, { short_id: "pri-1" });
    expect(out.ships.map((s: any) => s.subject)).not.toContain("Private change");
    expect(out.ships.map((s: any) => s.subject)).toContain("Add the checkout page");
  });

  test("nothing for a priority the viewer cannot read", async () => {
    const w = await shipsWorld();
    expect(await w.as(w.cy).query(ships, { short_id: "pri-1" })).toBeNull();
  });
});
