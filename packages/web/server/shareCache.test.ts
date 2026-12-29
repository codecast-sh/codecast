import { expect, spyOn, test } from "bun:test";
import { convex, fetchShared } from "./shareData";

// A copy kept here would go on showing messages after their owner turned the link off.
test("a message link is read every time; other shares are kept for a moment", async () => {
  let value: unknown = { conversation_id: "c" };
  const query = spyOn(convex, "query").mockImplementation(async () => value as any);
  try {
    for (const kind of ["message", "doc"] as const) expect(await fetchShared(kind, "cache-test")).toEqual({ value });
    value = null;
    expect(await fetchShared("message", "cache-test")).toEqual({ value: null });
    expect((await fetchShared("doc", "cache-test"))?.value).not.toBeNull();
    query.mockImplementation(async () => { throw new Error("down"); });
    expect(await fetchShared("message", "cache-test")).toBeNull();
  } finally { query.mockRestore(); }
});
