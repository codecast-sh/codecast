// A read and a push that cross, and a first read of a task made here (issue-sync.md S3, S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, jt } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { patchWithDigests, withDigests } from "./lib/issueDigests";
import { SECRET, edit, held, jira, open, push, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const DONE = { id: "9", name: "Done", statusCategory: { key: "done" } };
const TO_DO = { id: "1", name: "To Do", statusCategory: { key: "new" } };

describe("a read fetched while a push runs", () => {
  /** A held task, whose title and status were edited here and pushed in one go: the title write lands first, the status move a second later. */
  async function pushed(recorded?: string) {
    const { w, a, task, row } = await held();
    // A record of the status that is not what Jira holds (it moved there since, unread): the replaced value is Jira's own, as the push saw it.
    if (recorded) await w.t.run(async (ctx: any) => { const t = await withDigests(ctx, await ctx.db.get(task._id)); await patchWithDigests(ctx, task._id, { external: { ...t.external, seen: { ...t.external.seen, status: recorded } } }); });
    tick();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    const began = Date.now();
    const real = globalThis.fetch;
    // The status move comes a second after the title write.
    globalThis.fetch = ((input: any, init: any) => {
      if (init?.method === "POST" && String(input).endsWith("/transitions")) setSystemTime(Date.now() + 1000);
      return real(input, init);
    }) as typeof fetch;
    await edit(w, a, task._id, "title", "Typed here");
    await edit(w, a, task._id, "status", "in_progress");
    await push(w, task._id, ["title", "status"]);
    expect(j.f.status.id).toBe("s-31");
    return { w, a, row, j, began };
  }

  test("that shows the status as it was before the push does not put it back", async () => {
    const { w, a, row, began } = await pushed();
    // Fetched between the title write and the status move: the title is new, the status the old one, and the time is that of the title write.
    await w.apply(a.source, open({ summary: "Typed here", status: TO_DO, updated: jt(began) }));
    expect((await row()).status).toBe("in_progress");
    expect((await row()).title).toBe("Typed here");
    expect((await row()).external.seen.status).toBe("s-31");
  });

  test("also when the last read recorded another status than the one Jira held when the push looked", async () => {
    const { w, a, row, began } = await pushed("s-31");
    await w.apply(a.source, open({ summary: "Typed here", status: TO_DO, updated: jt(began) }));
    expect((await row()).status).toBe("in_progress");
  });

  test("also when the push carries a note for another field", async () => {
    const { w, a, task, row } = await held();
    tick();
    const panel = { version: 1, type: "doc", content: [{ type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph", content: [{ type: "text", text: "A panel Markdown cannot say" }] }] }] };
    jira({ summary: SECRET, description: panel, labels: ["hr"] });
    const began = Date.now();
    await edit(w, a, task._id, "title", "Typed here");
    await edit(w, a, task._id, "description", "Typed here too");
    await push(w, task._id, ["title", "description"]);
    expect((await row()).external.last_error).toContain("cannot write back");
    await w.apply(a.source, open({ summary: SECRET, description: panel, status: TO_DO, updated: jt(began) }));
    expect((await row()).title).toBe("Typed here");
  });

  test("and a change made in Jira after the push ended still applies, to the old value too", async () => {
    const { w, a, row } = await pushed();
    tick(1000);
    await w.apply(a.source, open({ summary: "Typed here", status: TO_DO, updated: jt(Date.now()) }));
    expect((await row()).status).toBe("open");
    tick();
    await w.apply(a.source, open({ summary: "Typed here", status: DONE, updated: jt(Date.now()) }));
    expect((await row()).status).toBe("done");
  });
});
