import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// ct-106887 / eg-6187: the new-session controls decide "blank" from the local
// row, which can trail the server by a moment. An agent, folder or machine
// pick that reaches a session whose first message the server already holds is
// refused ("Cannot reconfigure session with messages"). Each pick takes back
// what it painted and says, in one plain sentence, that the session has
// started; it never shows the raw "Server Error" text. (applyDispatchFailure
// keeps the refusal out of error tracking: lib/__tests__/dispatchBinding.test.ts.)
const source = readFileSync(new URL("./sessionControls.tsx", import.meta.url), "utf8");
const slice = (from: string, to: string) => {
  const a = source.indexOf(from);
  expect(a).toBeGreaterThan(-1);
  const b = source.indexOf(to, a);
  expect(b).toBeGreaterThan(a);
  return source.slice(a, b);
};

test("an agent pick that loses the race puts the agent and its model stamp back and says the session started", () => {
  const handler = slice("const handleAgentSwitch = useCallback(", "\n  }, [");
  // What the pick paints over is read before it paints.
  expect(handler.indexOf("const before = { agentType: currentAgent, model: row?.model ?? null, effort: row?.effort ?? null };"))
    .toBeLessThan(handler.indexOf("setConversationAgent(id, agentType)"));
  const refusal = handler.slice(handler.indexOf("if (isSessionStartedRefusal(err)) {"));
  expect(refusal).toContain("setConversationAgent(id, before.agentType)");
  expect(refusal).toContain("setConversationModel(id, { model: before.model, effort: before.effort })");
  expect(refusal).toContain("toast.error(SESSION_STARTED_NOTICE);\n            return;");
  // Answered before the generic write-error toast.
  expect(handler.indexOf("isSessionStartedRefusal(err)")).toBeLessThan(handler.indexOf("toastWriteError(err"));
});

test("a folder or machine pick that loses the race puts the folder back and says the session started", () => {
  const handler = slice("const handleSwitch = useCallback(", "const updateClientUI");
  const failure = handler.slice(handler.indexOf(".catch((err) => {"));
  expect(failure.indexOf("updateSessionProject(convexId!, prevPath)")).toBeLessThan(failure.indexOf("isSessionStartedRefusal(err) ? SESSION_STARTED_NOTICE"));
});

test("the sentence names the session as started, in plain words", async () => {
  const { SESSION_STARTED_NOTICE } = await import("../../lib/dispatchRefusal");
  expect(SESSION_STARTED_NOTICE).toMatch(/^This session has already started/);
  expect(SESSION_STARTED_NOTICE).not.toMatch(/Server Error|reconfigure|Cannot/);
});
