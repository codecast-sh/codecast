import { expect, test } from "bun:test";
import { lastAssistantText, openQuestionFromMessages } from "../useDecisionQueue";

test("poll and context readers share chronological ordering for an immutable transcript", () => {
  let reads = 0;
  const rows = Array.from({ length: 30 }, (_, i) => ({ role: "assistant", content: `Message ${i}`, get timestamp() { reads++; return i; }, tool_calls: i === 0 ? [{ id: "empty", name: "AskUserQuestion", input: "{}" }] : [] }));
  expect(openQuestionFromMessages(rows)).toBeNull();
  reads = 0;
  expect(lastAssistantText(rows)).toBe("Message 29");
  expect(reads).toBe(0);
  const next = [{ role: "assistant", content: "Latest", timestamp: 40 }, ...rows];
  expect(lastAssistantText(next)).toBe("Latest");
});

test("poll results and timestamp ties preserve the existing selection order", () => {
  const question = { role: "assistant", timestamp: 2, tool_calls: [{ id: "ask", name: "AskUserQuestion", input: JSON.stringify({ questions: [{ question: "Choose?", options: [{ label: "A" }] }] }) }] };
  expect(openQuestionFromMessages([question])?.toolUseId).toBe("ask");
  expect(openQuestionFromMessages([question, { role: "user", timestamp: 3, tool_results: [{ tool_use_id: "ask" }] }])).toBeNull();
  expect(lastAssistantText([{ role: "assistant", timestamp: 1, content: "First" }, { role: "assistant", timestamp: 1, content: "Second" }])).toBe("Second");
});


test("a transcript without question tools needs no chronological sort", () => {
  const rows = [{ role: "assistant", content: "Answer", get timestamp(): number { throw new Error("sorted a transcript with no questions"); }, tool_calls: [{ name: "Read", id: "read", input: "{}" }] }, { role: "user", content: "Prompt", timestamp: 1 }];
  expect(openQuestionFromMessages(rows)).toBeNull();
});
