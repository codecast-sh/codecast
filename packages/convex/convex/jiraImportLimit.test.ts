// An import a rate limit stops goes on from the page it was reading, and gives up only when the limit keeps it at one page (issue-sync.md S6).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

/** A project of three pages that answers 429 to the page after the first, `limits` times. */
function pages(limits: number) {
  let limited = 0;
  const asked: Array<string | undefined> = [];
  const fake = fakeJira(alive((c) => {
    if (c.method !== "POST" || c.path !== "/rest/api/3/search/jql") return undefined;
    if (String(c.body.jql).includes("project !=")) return { body: { issues: [], isLast: true } };
    const token: string | undefined = c.body.nextPageToken;
    asked.push(token);
    if (token === "p2" && limited < limits) { limited++; return { status: 429, body: {}, headers: { "Retry-After": "120" } }; }
    if (token === undefined) return { body: { issues: [issue({ id: "10001", key: "ENG-1" })], isLast: false, nextPageToken: "p2" } };
    if (token === "p2") return { body: { issues: [issue({ id: "10002", key: "ENG-2" })], isLast: false, nextPageToken: "p3" } };
    return { body: { issues: [issue({ id: "10003", key: "ENG-3" })], isLast: true } };
  }));
  globalThis.fetch = fake.fetch;
  return { asked };
}
const jobs = async (w: any) => (await w.scheduled()).filter((x: any) => x.name.includes("importSource"));

test("an import a rate limit stopped goes on from the page it was reading, and does not read the first page again", async () => {
  const { w, a } = await (async () => { const w = await world(); return { w, a: await w.mk("alpha") }; })();
  const { asked } = pages(1);
  await w.t.action(internal.issueSync.importSource, { source_id: a.source });
  expect((await w.tasks()).map((t: any) => t.external.identifier)).toEqual(["ENG-1"]);
  expect((await w.src(a.source)).last_error).toContain("retry in 120s");
  const next = await jobs(w);
  expect(next).toHaveLength(1);
  expect(next[0].args[0].after).toBe("p2");
  await w.t.action(internal.issueSync.importSource, next[0].args[0]);
  expect((await w.tasks()).map((t: any) => t.external.identifier).sort()).toEqual(["ENG-1", "ENG-2", "ENG-3"]);
  // The first page was asked once, and the limited page twice.
  expect(asked).toEqual([undefined, "p2", "p2", "p3"]);
  expect((await w.src(a.source)).last_error).toBeUndefined();
  expect((await w.src(a.source)).last_synced_at).toBeGreaterThan(0);
});

test("a limit that keeps an import at one page ends in an error after the tries, and the next sync starts over", async () => {
  const w = await world();
  const a = await w.mk("alpha");
  pages(1000);
  let args: any = { source_id: a.source, after: "p2", limited: 0 };
  for (let i = 0; i < 25; i++) {
    await w.t.action(internal.issueSync.importSource, args);
    const next = (await jobs(w)).filter((x: any) => (x.args[0].limited ?? -1) > (args.limited ?? 0));
    if (next.length === 0) break;
    args = next[next.length - 1].args[0];
  }
  expect(args.limited).toBe(19);
  expect((await w.src(a.source)).last_error).toContain("20 times at the same page");
  expect((await w.src(a.source)).last_synced_at).toBeUndefined();
});
