// A write to Jira whose answer never came (a 502, a dropped connection, an action that died after the PUT): the issue may hold it, and the
// next edit of the person must not look like Jira's change (issue-sync.md S3, S14, `external.sent`).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { SECRET, deliver, edit, held, jira, open, push, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

/** Every PUT that arrives lands, and is answered the way `how` says while `bad()` holds. */
const unanswered = (how: string, bad: () => boolean) => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await real(i, init);
    if (init?.method === "PUT" && bad()) { if (how.startsWith("502")) return new Response("Bad gateway", { status: 502 }); throw new TypeError("fetch failed"); }
    return r;
  }) as any;
};
const settleAll = async (w: any, a: any, row: () => Promise<any>) => {
  const retry = (await w.scheduled()).filter((x: any) => x.name.includes("pushTask") && x.args[0].attempt);
  if (retry[0]) { tick(60_000); await w.t.action(internal.issueSync.pushTask, retry[0].args[0]); }
  tick(15 * 60_000);
  await deliver(w, a);
  return (await row()).title;
};

for (const how of ["502 after the write", "connection dropped after the write"]) test(`a title written but answered with a ${how}: the person's next edit is not lost`, async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  let bad = true;
  unanswered(how, () => { const was = bad; bad = false; return was; });
  await edit(w, a, task._id, "title", "First edit");
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect(j.f.summary).toBe("First edit");
  tick(5000);
  await edit(w, a, task._id, "title", "Second edit");
  await push(w, task._id, ["title"]);
  const note = (await row()).external.last_error;
  expect(await settleAll(w, a, row)).toBe("Second edit");
  expect({ jira: j.f.summary, note }).toEqual({ jira: "Second edit", note: undefined });
});

test("several writes in a row without an answer: the last edit still wins whichever of them Jira holds", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  let n = 0;
  unanswered("502", () => n++ < 3);
  for (const title of ["First", "Second", "Third"]) {
    await edit(w, a, task._id, "title", title);
    await holding(async () => { await push(w, task._id, ["title"]); });
    expect(j.f.summary).toBe(title);
    tick(5000);
  }
  expect((await row()).external.sent.title).toHaveLength(3);
  await edit(w, a, task._id, "title", "Fourth");
  await push(w, task._id, ["title"]);
  expect((await row()).external.sent).toBeUndefined();   // the answer of this one settles them all
  tick(15 * 60_000);
  await deliver(w, a);
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Fourth", jira: "Fourth" });
});

test("a description written but not answered: the next edit is not lost either", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  let bad = true;
  unanswered("502", () => { const was = bad; bad = false; return was; });
  await edit(w, a, task._id, "description", "First text");
  await holding(async () => { await push(w, task._id, ["description"]); });
  tick(5000);
  await edit(w, a, task._id, "description", "Second text");
  await push(w, task._id, ["description"]);
  tick(15 * 60_000);
  await deliver(w, a);
  expect({ here: (await row()).description, note: (await row()).external.last_error }).toEqual({ here: "Second text", note: undefined });
  expect(JSON.stringify(j.f.description)).toContain("Second text");
});

test("a push that died after its write landed: what the person typed while its lease ran is not lost", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  await edit(w, a, task._id, "title", "First edit");
  await holding(async () => {
    // The PUT lands and its answer never comes: the action is dead from here, as at a deploy.
    const real = globalThis.fetch;
    const landed = new Promise<void>((done) => { globalThis.fetch = (async (i: any, init: any) => { const r = await real(i, init); if (init?.method === "PUT") { globalThis.fetch = real; done(); return await new Promise(() => {}); } return r; }) as any; });
    void w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    await landed;
    expect(j.f.summary).toBe("First edit");
    const lease = (await row()).external.push_lease;
    tick(60_000);
    await edit(w, a, task._id, "title", "Second edit");
    expect(await push(w, task._id, ["title"])).toEqual({ skipped: "queued" });
    tick(4 * 60_000 + 1000);
    await w.t.mutation(internal.issuePush.expire, { task_id: task._id, lease });
    const next = (await w.scheduled()).filter((x: any) => x.name.includes("pushTask")).pop();
    await w.t.action(internal.issueSync.pushTask, next.args[0]);
  });
  tick();
  await deliver(w, a);
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Second edit", jira: "Second edit" });
});

test("a read that shows the write settles it: nothing is kept of it, and a later change in Jira is Jira's", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  let bad = true;
  unanswered("502", () => { const was = bad; bad = false; return was; });
  await edit(w, a, task._id, "title", "First edit");
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect((await row()).external.sent.title).toHaveLength(1);
  tick(15 * 60_000);
  await deliver(w, a);
  expect((await row()).external.sent).toBeUndefined();
  tick(60_000);
  j.f.summary = "Changed in Jira";
  j.f.updated = new Date(Date.now()).toISOString().replace("Z", "+0000");
  await deliver(w, a);
  expect((await row()).title).toBe("Changed in Jira");
});

test("a level set after an unanswered write keeps the memory of it, as a digest: the placeholder never reaches Jira and our own text coming back is never Jira's", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  let bad = true;
  unanswered("502", () => { const was = bad; bad = false; return was; });
  await edit(w, a, task._id, "title", "First edit");
  await holding(async () => { await push(w, task._id, ["title"]); });
  tick();
  await w.apply(a.source, secret({ summary: "First edit" }));
  expect((await row()).external.restricted).toBe(true);
  // Kept like the record of what Jira held, and only as a digest, only to answer "is this ours": the write may still land, and it is never sent again.
  expect((await row()).external.sent).toEqual({ title: [expect.stringMatching(/^[0-9a-f]+$/)] });
  tick();
  await w.apply(a.source, open({ summary: "First edit", updated: new Date(Date.now()).toISOString().replace("Z", "+0000") }));
  expect((await row()).title).toBe("First edit");
  tick(15 * 60_000);
  await deliver(w, a);
  expect(j.f.summary).toBe("First edit");
  expect(j.puts).toHaveLength(1);
});

test("only the last few unanswered writes of a field are kept", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  unanswered("502", () => true);
  for (const title of ["T1", "T2", "T3", "T4", "T5", "T6"]) {
    await edit(w, a, task._id, "title", title);
    await holding(async () => { await push(w, task._id, ["title"]); });
    tick(5000);
  }
  expect((await row()).external.sent.title).toHaveLength(4);
});

test("a read that shows the unanswered write while the person has typed again does not put the write over the newer edit", async () => {
  const { w, a, task, row } = await held();
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
  let bad = true;
  unanswered("502", () => { const was = bad; bad = false; return was; });
  await edit(w, a, task._id, "title", "First edit");
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect(j.f.summary).toBe("First edit");
  tick(5000);
  // Typed here and not pushed yet, when the read of Jira's own write arrives.
  await edit(w, a, task._id, "title", "Second edit");
  await deliver(w, a);
  expect((await row()).title).toBe("Second edit");
  await push(w, task._id, ["title"]);
  expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Second edit", jira: "Second edit" });
});
