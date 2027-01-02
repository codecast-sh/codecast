import { expect, test } from "bun:test";
import { toRows } from "../sessionInlineRows";

const say = (_id: string, content: string, over = {}) => ({ _id, role: "assistant", timestamp: 1, content, ...over });

test("an embedded thread draws no pass, and keeps what stands beside one", () => {
  const rows = toRows([
    say("a", "Booked."),
    say("b", "[pass]"),
    say("c", "[pass]", { tool_calls: [{ id: "t", name: "AskUserQuestion", input: "{}" }] }),
    say("d", "[pass]", { images: [{ media_type: "image/png" }] }),
  ] as any);
  expect(rows.map((r) => [r.key, r.role === "assistant" && !!r.msg, r.role === "assistant" && r.tools])).toEqual([["a", true, 0], ["c", false, 1], ["d", true, 0]]);
});
