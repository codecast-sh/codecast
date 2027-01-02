import { expect, test } from "bun:test";
import type { Message } from "../../components/conversation/types";
import { buildCompositeTimeline } from "../compositeTimeline";
import { buildTurnAggregates } from "../turnAggregates";

const tool = (id: string) => [{ id, name: "Bash", input: JSON.stringify({ command: "ls" }) }];
const picture = (tool_use_id?: string) => [{ media_type: "image/png", storage_id: "kg1", tool_use_id }];

function aggregate(rows: Array<Record<string, unknown>>) {
  const messages = rows.map((r, i) => ({ _id: `m${i}`, role: "assistant", content: "", timestamp: i * 60_000, ...r })) as unknown as Message[];
  return buildTurnAggregates({ timeline: buildCompositeTimeline(messages, [], []), messages, userKindOf: () => "normal", messageAuthors: new Map(), hasMoreBelow: false, passedHeadOf: new Map() });
}

test("a picture with no words stays on screen, and the tools after it fold under it", () => {
  const r = aggregate([{ role: "user", content: "Draw it" }, { content: "Drawing." }, { tool_calls: tool("a") }, { images: picture() }, { tool_calls: tool("b") }]);
  expect([...r.absorbed]).toEqual(["m2", "m4"]);
  expect(r.receiptOf.get("m1")!.map((e) => e.messageId)).toEqual(["m2"]);
  expect(r.receiptOf.get("m3")!.map((e) => e.messageId)).toEqual(["m4"]);
});

test("a tool's own screenshot still folds with the tool", () => {
  const r = aggregate([{ role: "user", content: "Look" }, { content: "Looking." }, { tool_calls: tool("a"), images: picture("a") }]);
  expect([...r.absorbed]).toEqual(["m2"]);
});
