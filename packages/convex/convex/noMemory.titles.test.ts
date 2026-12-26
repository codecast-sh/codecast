import { afterEach, describe, expect, test } from "bun:test";
import { finishBackends } from "./originator.testkit";
import { world } from "./noMemory.world.testkit";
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
