import { expect, test } from "bun:test";
import { readStopLosses } from "./stopLosses";

test("each session's losses come back by id; one refused or never answered is null, not nothing to lose", async () => {
  let at = 0, most = 0;
  const convex = {
    query: async (_fn: unknown, { conversation_id: id }: { conversation_id: string }) => {
      most = Math.max(most, ++at);
      await new Promise((r) => setTimeout(r, 1));
      at--;
      if (id === "refused") throw new Error("nope");
      if (id === "silent") return new Promise(() => {});
      if (id === "foreign") return null;
      return [{ _id: id, title: null, reason: null, queued: false }];
    },
  };
  const many = Array.from({ length: 30 }, (_, i) => `s${i}`);
  const out = await readStopLosses(convex, ["refused", "silent", "foreign", ...many, "s0"], 40);
  expect([out.refused, out.silent, out.foreign]).toEqual([null, null, null]);
  expect(out.s0).toEqual([{ _id: "s0", title: null, reason: null, queued: false }]);
  expect(Object.keys(out)).toHaveLength(33);
  expect(most).toBeLessThanOrEqual(8);
});
