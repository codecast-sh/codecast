import { describe, expect, test } from "bun:test";
import { buildFreeTextPayload, buildKeysPayload, buildPollPayload, buildSingleAnswerPayload, type PollQuestion } from "../pollPayload";

// Every answer carries the call it answers (`tool_use_id`) where the builder's caller knows it, so the
// daemon presses it only while that call is the one waiting. Without the id the payload is what it always was.

const q: PollQuestion = { question: "Which?", options: [{ label: "A (Recommended)" }, { label: "B" }] };
const two: PollQuestion[] = [q, { question: "And?", options: [{ label: "X" }, { label: "Y" }] }];

describe("the call an answer answers", () => {
  test("a key answer, a submitted form and a typed answer carry it", () => {
    expect(JSON.parse(buildPollPayload([q], { 0: [{ key: "2", label: "B" }] }, "toolu_1"))).toEqual({ __cc_poll: true, keys: ["2"], display: "B", tool_use_id: "toolu_1" });
    expect(JSON.parse(buildPollPayload(two, { 0: [{ key: "1", label: "A" }], 1: [{ key: "2", label: "Y" }] }, "toolu_1")).tool_use_id).toBe("toolu_1");
    expect(JSON.parse(buildPollPayload([q], { 0: [{ key: "3", label: "mine", text: "mine" }] }, "toolu_1"))).toEqual({ __cc_poll: true, text: "mine", display: "mine", tool_use_id: "toolu_1" });
    expect(JSON.parse(buildFreeTextPayload(" words ", "toolu_1"))).toEqual({ __cc_poll: true, text: "words", display: "words", tool_use_id: "toolu_1" });
    expect(JSON.parse(buildSingleAnswerPayload(q, 1, "toolu_1")).tool_use_id).toBe("toolu_1");
    expect(JSON.parse(buildKeysPayload(["4"], "Requested changes", "toolu_1", "notes"))).toEqual({ __cc_poll: true, keys: ["4"], text: "notes", display: "Requested changes", tool_use_id: "toolu_1" });
  });

  test("without a call the payload is exactly what it was", () => {
    expect(buildPollPayload([q], { 0: [{ key: "2", label: "B" }] })).toBe('{"__cc_poll":true,"keys":["2"],"display":"B"}');
    expect(buildFreeTextPayload("words")).toBe('{"__cc_poll":true,"text":"words","display":"words"}');
    expect(buildKeysPayload(["1"], "Start (clear context)")).toBe('{"__cc_poll":true,"keys":["1"],"display":"Start (clear context)"}');
    expect(buildKeysPayload(["4"], "Requested changes", undefined, "notes")).toBe('{"__cc_poll":true,"keys":["4"],"text":"notes","display":"Requested changes"}');
  });

  test("a scraped terminal dialog is no call of the agent's and is never named", () => {
    expect(JSON.parse(buildPollPayload([q], { 0: [{ key: "2", label: "B" }] }, "interactive-prompt-9f2c")).tool_use_id).toBeUndefined();
    expect(JSON.parse(buildKeysPayload(["1"], "Continue", "interactive-prompt-9f2c")).tool_use_id).toBeUndefined();
  });
});
