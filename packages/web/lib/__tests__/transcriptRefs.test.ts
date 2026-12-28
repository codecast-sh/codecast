import { describe, expect, test } from "bun:test";
import { TRANSCRIPT_TAIL, transcriptRefs, transcriptRefsSig } from "../transcriptRefs";

const msg = (id: string, content?: string) => ({ _id: id, content });
const state = (messages: Record<string, any[]>, order: string[]) => ({ messages, warmProtectedIds: new Set(order) }) as any;

describe("transcriptRefs", () => {
  test("names what the newest messages of the conversations on top refer to, top first, once each", () => {
    const s = state({ a: [msg("1", "see ct-4102 and op-7"), msg("2", "again ct-4102")], b: [msg("3", "pl-88")], cold: [msg("4", "ct-9999")] }, ["a", "b"]);
    expect(transcriptRefs(s).map((r) => r.id)).toEqual(["ct-4102", "op-7", "pl-88"]);
  });

  test("leaves out what is further back than the first screen", () => {
    const old = [msg("0", "ct-1111"), ...Array.from({ length: TRANSCRIPT_TAIL }, (_, i) => msg(`m${i}`, "nothing"))];
    expect(transcriptRefs(state({ a: old }, ["a"]))).toEqual([]);
  });

  test("a message that names nothing new leaves the signature as it was", () => {
    const first = [msg("1", "ct-4102")];
    const before = transcriptRefsSig(state({ a: first }, ["a"]));
    expect(before).not.toBe("");
    expect(transcriptRefsSig(state({ a: [...first, msg("2", "a streamed token")] }, ["a"]))).toBe(before);
  });
});
