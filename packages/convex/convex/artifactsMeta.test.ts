import { describe, expect, test } from "bun:test";
import { metaExtras } from "./artifacts";

// ?meta=1's one read after the gates: by the artifact's id, never its slug.
// Its own file because artifacts.test.ts sits at its max-lines pin.
function ctxFor(rows: Array<Record<string, any>>) {
  return {
    db: {
      get: async (id: string) => rows.find((r) => r._id === id) ?? null,
      query: (table: string) => ({
        withIndex: (_name: string, f: (q: any) => any) => {
          const conds: Array<[string, unknown]> = [];
          const q = { eq: (field: string, value: unknown) => (conds.push([field, value]), q) };
          f(q);
          const hits = rows.filter((r) => r._table === table && conds.every(([k, v]) => r[k] === v));
          return { collect: async () => hits, first: async () => hits[0] ?? null };
        },
      }),
    },
  };
}

describe("metaExtras", () => {
  const art = { _table: "artifacts", _id: "a1", slug: "s1", version: 3, title: "Now", size: 100, updated_at: 2000 };
  const v1 = { _table: "artifact_versions", _id: "v1", artifact_id: "a1", version: 1, title: "T1", size: 10, published_at: 1100, edited_by: "link editor" };
  const v2 = { _table: "artifact_versions", _id: "v2", artifact_id: "a1", version: 2, title: "T2", size: 20, published_at: 1200 };

  test("returns the 5-field version rows newest first, and no agent without a session", async () => {
    const out = await (metaExtras as any)._handler(ctxFor([art, v1, v2]), { artifact_id: "a1" });
    expect(out).toEqual({
      versions: [
        { version: 3, title: "Now", size: 100, published_at: 2000, edited_by: null },
        { version: 2, title: "T2", size: 20, published_at: 1200, edited_by: null },
        { version: 1, title: "T1", size: 10, published_at: 1100, edited_by: "link editor" },
      ],
      agent: null,
    });
  });

  test("a deleted page reads as null", async () => {
    expect(await (metaExtras as any)._handler(ctxFor([]), { artifact_id: "a1" })).toBeNull();
  });
});
