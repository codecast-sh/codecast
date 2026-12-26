import { afterEach, describe, expect, test } from "bun:test";
import { finishBackends } from "./originator.testkit";
import { world } from "./noMemory.world.testkit";

afterEach(finishBackends);

// /cli/inbox answers the rows an agent names and no others. The gate judges the names a call carries, so a name that
// resolves to nothing, a label beside a name and a list longer than the gate checks must not widen the answer.

async function inboxWorld() {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const bucket = await ctx.db.insert("inbox_buckets", { user_id: w.ana, name: "later", created_at: 1, updated_at: 1 });
    await ctx.db.insert("bucket_assignments", { user_id: w.ana, conversation_id: w.other, bucket_id: bucket, updated_at: 1 });
  });
  const listed = async (body: Record<string, unknown>, session?: string) => {
    const r = await w.call("/cli/inbox", body, session);
    return { status: r.status, ids: ((r.body?.sessions ?? []) as Array<{ session_id: string }>).map((s) => s.session_id).sort(), body: r.body };
  };
  return { ...w, listed };
}

describe("/cli/inbox for an agent that names sessions", () => {
  test("a name that resolves to nothing lists nothing, not the whole inbox", async () => {
    const w = await inboxWorld();
    expect((await w.listed({ show_all: true }, "sess-other")).ids).toContain("sess-other");
    for (const session of ["sess-quiet", "sess-other"]) {
      const r = await w.listed({ session_ids: ["nobody"], show_all: true }, session);
      expect(r.status).toBe(200);
      expect(r.ids, session).toEqual([]);
    }
  });

  test("a label beside a name does not add the sessions filed under it", async () => {
    const w = await inboxWorld();
    const quiet = await w.listed({ session_ids: ["sess-quiet"], label: "later", show_all: true }, "sess-quiet");
    expect(quiet.status).toBe(200);
    expect(quiet.ids).not.toContain("sess-other");
    const plain = await w.listed({ session_ids: ["sess-other"], label: "later", show_all: true }, "sess-other");
    expect(plain.ids).toEqual(["sess-other"]);
    // The summary of the person's filing is not part of a named read either.
    expect(plain.body.labels).toEqual([]);
  });

  test("an id past the 100 the gate checks is not answered", async () => {
    const w = await inboxWorld();
    const filler = Array.from({ length: 100 }, (_, i) => `nobody-${i}`);
    const r = await w.listed({ session_ids: [...filler, "sess-other"], show_all: true }, "sess-quiet");
    expect(r.status).toBe(200);
    expect(r.ids).toEqual([]);
    // Nothing was left out by the gate, so no count is added.
    expect(r.body.left_out).toBeUndefined();
  });

  test("the person's own call keeps the label view and the whole inbox", async () => {
    const w = await inboxWorld();
    expect((await w.listed({ session_ids: ["sess-quiet"], label: "later", show_all: true })).ids).toEqual(["sess-other"]);
    expect((await w.listed({ session_ids: ["nobody"], show_all: true })).ids).toEqual(["sess-other", "sess-quiet"]);
  });
});
