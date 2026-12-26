import { afterEach, describe, expect, test } from "bun:test";
import { finishBackends } from "./originator.testkit";
import { teamWorld, world } from "./noMemory.world.testkit";
import { MARK_PLAIN, MARK_QUIET, TITLE_ROWS as ROWS, reach, type Direction } from "./noMemory.openRoutes.testkit";

afterEach(finishBackends);

// The routes that stay open for a work object and name a session by its title (a trigger, a priority, a proposal, a
// role's brief, a page's state). The sweep seeds each of them against a session without memory and an ordinary one: the
// row stays for everybody, and the title of the session behind it goes where an agent is not told of that session.

const asked = (caller: string, target: "quiet" | "plain", forbidden: string): Direction => ({ name: `${caller} names ${target}`, caller, forbidden, target });
const text = async (path: string, d: Direction) => (await reach(path, d) as unknown as { full: string; status: number });

describe("a work object names the session behind it only to those who may be told of it", () => {
  for (const [path, row] of Object.entries(ROWS)) {
    test(path, async () => {
      // An ordinary agent: the row of a session without memory stays, its title does not; an ordinary session's title stays.
      const ofQuiet = await text(path, asked("sess-caller", "quiet", MARK_QUIET));
      expect(ofQuiet.status, "agent, quiet row").toBe(200);
      expect(ofQuiet.full, "the row stays for an agent").toContain(`${row}`);
      expect(ofQuiet.full, "an agent is told of a session without memory").not.toContain(MARK_QUIET);
      const ofPlain = await text(path, asked("sess-caller", "plain", MARK_QUIET));
      expect(ofPlain.full, "an agent is still told of an ordinary session").toContain(MARK_PLAIN);
      // A session without memory: the ordinary session's title is not told, the row stays.
      const fromQuiet = await text(path, asked("sess-quietCaller", "plain", MARK_PLAIN));
      expect(fromQuiet.status, "quiet, ordinary row").toBe(200);
      expect(fromQuiet.full, "the row stays for a session without memory").toContain(`${row}`);
      expect(fromQuiet.full, "a session without memory is told of an ordinary session").not.toContain(MARK_PLAIN);
      // The person's own call, which names no session, is told of both.
      const person = await text(path, asked("", "quiet", ""));
      expect(person.full, "the person").toContain(MARK_QUIET);
      expect((await text(path, asked("", "plain", ""))).full, "the person").toContain(MARK_PLAIN);
    });
  }
});

describe("a route that switches a session names it, and answers with its title", () => {
  test("/cli/sessions/switch is behind the gate, by either name of the session", async () => {
    const w = await world();
    for (const body of [{ session: "sess-quiet" }, { conversation_id: String(w.quiet) }]) {
      const res = await w.call("/cli/sessions/switch", { ...body, agent_type: "codex" }, "sess-other");
      expect(res.status, JSON.stringify(body)).toBe(403);
      expect(res.body.no_memory).toBe(true);
    }
  });
});

describe("a page row written by a session without memory", () => {
  test("is announced to the page's watchers without the session's title", async () => {
    const w = await world();
    await w.t.run(async (ctx: any) => {
      const storage = await ctx.storage.store(new Blob(["<html></html>"], { type: "text/html" }));
      const now = Date.now();
      const artifact = await ctx.db.insert("artifacts", { slug: "pg", user_id: w.ana, title: "Page", storage_id: storage, size: 13, version: 1, created_at: now, updated_at: now } as any);
      // A session that watches the page: without one armed, a write announces nothing.
      await ctx.db.insert("agent_tasks", { user_id: w.ana, short_id: "tw-1", title: "Watch", prompt: "page changed", schedule_type: "event", mode: "propose", status: "scheduled", retry_count: 0, run_count: 0, created_at: now, event_filter: { event_type: "page_state", page_id: String(artifact) } } as any);
      await ctx.db.insert("page_state_config", { artifact_id: artifact, collections_json: JSON.stringify([{ id: "notes", read: "owner", write: "owner", own: false }]), workspace: `user:${w.ana}`, updated_at: now });
    });
    const wrote = async (session: string) => {
      const res = await w.call("/cli/artifacts/state", { target: "pg", collection: "notes", op: "set", key: `k-${session}`, value_json: "1", session_id: session }, session);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    await wrote("sess-quiet");
    await wrote("sess-other");
    const told = await w.t.run(async (ctx: any) => JSON.stringify((await ctx.db.system.query("_scheduled_functions").collect()).map((f: any) => f.args)));
    expect(told).toContain("(Ordinary one) set k-sess-other");
    expect(told).not.toContain("Quiet one");
    expect(told).toContain("(agent) set k-sess-quiet");
  });
});

describe("the owners of a session name the session it came from only to those who may be told of it", () => {
  test("an agent reading a child's owners is not told the title of a parent without memory", async () => {
    const w = await teamWorld();
    await w.conv({ title: "Child of the quiet one", session_id: "sess-kid", parent_conversation_id: w.quiet });
    const owners = (as?: string) => w.call("/cli/sessions/owners", { session_id: "sess-kid" }, as);
    const person = await owners();
    expect(person.status).toBe(200);
    expect(JSON.stringify(person.body), "the person").toContain("Quiet one");
    const agent = await owners("sess-other");
    expect(agent.status).toBe(200);
    expect(JSON.stringify(agent.body), "the row stays for an agent").toContain("parent_session");
    expect(JSON.stringify(agent.body), "an agent is not told the parent's title").not.toContain("Quiet one");
    // A session without memory is told no title at all, not even of the session it runs under.
    const quiet = await owners("sess-quiet");
    expect(JSON.stringify(quiet.body)).not.toContain("Quiet one");
  });
});
