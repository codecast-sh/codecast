import { describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { parseSideQuestion, SIDE_QUESTION_COMMAND, withSideQuestionCommand } from "../builtinCommands";
import { resolveSessionSkills } from "../sessionSkills";
import { readFileSync } from "node:fs";
import { SIDE_ANSWER_STALL_MS, sendSideQuestion, sideAnswerErrorText, sideAnswerView, sideRefusalText, visibleSideAnswers } from "../sideAnswers";
import { jointCandidatesOf } from "../jointSend";
import { sideAnswerStub } from "../../store/sideAnswerTypes";

describe("parseSideQuestion", () => {
  test("takes the question after /btw, multi-line included", () => {
    expect(parseSideQuestion("/btw what did it change in auth?")).toBe("what did it change in auth?");
    expect(parseSideQuestion("  /btw   why\nthis way? ")).toBe("why\nthis way?");
  });
  test("a bare /btw opens the panel with no question", () => {
    expect(parseSideQuestion("/btw")).toBe("");
    expect(parseSideQuestion("/btw   ")).toBe("");
  });
  test("anything else is for the agent", () => {
    expect(parseSideQuestion("/btwx hello")).toBeNull();
    expect(parseSideQuestion("by the way /btw hello")).toBeNull();
    expect(parseSideQuestion("/compact")).toBeNull();
    expect(parseSideQuestion("btw hello")).toBeNull();
  });
});

describe("the composer's slash list", () => {
  test("where /btw is a side question, codecast's command replaces the agent's, once", () => {
    const skills = withSideQuestionCommand(resolveSessionSkills({ agentType: "claude_code" }));
    expect(skills.filter((s) => s.name === "btw")).toEqual([SIDE_QUESTION_COMMAND]);
    expect(withSideQuestionCommand(resolveSessionSkills({ agentType: "codex" })).some((s) => s.name === "btw")).toBe(true);
  });
  test("elsewhere the agent's list is untouched", () => {
    const skills = resolveSessionSkills({ agentType: "claude_code" });
    expect(skills.find((s) => s.name === "btw")?.description).not.toBe(SIDE_QUESTION_COMMAND.description);
  });
});

describe("sideRefusalText", () => {
  test("an older backend without the action reads as not available", () => {
    expect(sideRefusalText("[CONVEX M(dispatch:dispatch)] [Request ID: 1] Server Error\nUncaught Error: Unknown dispatch action\n    at handler (x)")).toBe("Side answers are not available here yet.");
  });
  test("the server's own refusal is kept", () => {
    expect(sideRefusalText("You do not have access to read this session")).toBe("You do not have access to read this session");
  });
});

describe("sideAnswerView", () => {
  const now = 1_800_000_000_000;
  const stub = sideAnswerStub({ conversationId: "c1", question: " Why? ", clientId: "btw:1", now });
  test("a fresh stub is pending, with its question trimmed", () => {
    expect(stub.question).toBe("Why?");
    expect(sideAnswerView(stub, now + 1000)).toEqual({ kind: "pending" });
  });
  test("a pending row stops claiming an answer is coming after the stall bound", () => {
    expect(sideAnswerView(stub, now + SIDE_ANSWER_STALL_MS + 1).kind).toBe("failed");
  });
  test("an answered row shows its answer and citations", () => {
    const view = sideAnswerView({ ...stub, status: "answered", answer: "Because (msg 3).", citations: [{ line: 3, message_id: "m3" }] }, now);
    expect(view).toEqual({ kind: "answered", answer: "Because (msg 3).", citations: [{ line: 3, message_id: "m3" }] });
  });
  test("a failed row shows the reason in the panel's words, the server's own when it gave one", () => {
    expect(sideAnswerView({ ...stub, status: "failed", error_code: "FORBIDDEN" }, now)).toEqual({ kind: "failed", message: "You do not have access to read this session." });
    expect(sideAnswerView({ ...stub, status: "failed", error_code: "FORBIDDEN", error_message: "This team's sessions are not sent to Anthropic" }, now))
      .toEqual({ kind: "failed", message: "This team's sessions are not sent to Anthropic" });
  });
});

describe("sideAnswerErrorText", () => {
  test("maps coded refusals to the panel's words", () => {
    expect(sideAnswerErrorText("RATE_LIMITED", "You have asked a lot this hour. Try again in 12 min")).toBe("You have asked a lot this hour. Try again in 12 min");
    expect(sideAnswerErrorText("INVALID", "The question is 2400 characters; keep it under 2000")).toBe("The question is 2400 characters; keep it under 2000");
    expect(sideAnswerErrorText("MODEL_FAILED", "The model did not answer (credit balance is too low)")).toContain("credit balance");
    expect(sideAnswerErrorText(undefined, undefined)).toBe("Could not answer just now. Try again in a moment.");
  });
});

describe("visibleSideAnswers", () => {
  const now = 1_800_000_000_000;
  const row = (id: string, question: string, status: "answered" | "failed" | "pending") => ({ ...sideAnswerStub({ conversationId: "c1", question, clientId: id, now }), status });
  test("a failed question asked again shows once, as its retry", () => {
    const rows = [row("a", "Why?", "failed"), row("b", "What changed?", "failed"), row("c", "Why?", "pending")];
    expect(visibleSideAnswers(rows, now).map((r) => r.client_id)).toEqual(["b", "c"]);
  });
  test("answered rows with the same question all stay", () => {
    const rows = [row("a", "Why?", "answered"), row("b", "Why?", "answered")];
    expect(visibleSideAnswers(rows, now)).toHaveLength(2);
  });
});

describe("send together", () => {
  test("a teammate's side question never joins the turn", () => {
    const rows = [
      { user_id: "u1", user_name: "Ada", draft_text: "/btw did it migrate the index?" },
      { user_id: "u2", user_name: "Bo", draft_text: "also bump the timeout" },
    ] as any;
    expect(jointCandidatesOf(rows).map((c) => c.from)).toEqual(["Bo"]);
  });
});

describe("sendSideQuestion", () => {
  test("a blank question is not sent, and a session still on its stub id says it is starting", async () => {
    expect(await sendSideQuestion("any", "   ")).toBeNull();
    expect(await sendSideQuestion("stub-not-a-convex-id", "why?")).toBe("This session is still starting. Ask again in a moment.");
  });

  // "Ask again" on a failed row, tapped twice before the first send settles,
  // is one question, not two rows.
  test("the same question sent twice while the first is settling is sent once", async () => {
    const CONV = "k57abcdefghijklmnopqrstuvwxyz012";
    const sent: string[] = [];
    const original = useInboxStore.getState().askSideQuestion;
    const settle: Record<string, () => void> = {};
    useInboxStore.setState({
      askSideQuestion: ((_c: string, q: string) => { sent.push(q); return new Promise<void>((r) => { settle[q] = r; }); }) as never,
    });
    try {
      const first = sendSideQuestion(CONV, "why?");
      const second = sendSideQuestion(CONV, "  why?  ");
      const other = sendSideQuestion(CONV, "how?");
      expect(sent).toEqual(["why?", "how?"]);
      settle['why?']();
      settle['how?']();
      await Promise.all([first, second, other]);
      // Settled: asking it again later is a new question.
      const again = sendSideQuestion(CONV, "why?");
      expect(sent).toEqual(["why?", "how?", "why?"]);
      settle['why?']();
      await again;
    } finally {
      useInboxStore.setState({ askSideQuestion: original });
    }
  });

  // The phone's bundle reaches this file (the Ask sheet), and a DOM toast
  // library does not belong in it: the web toasts in lib/askSideQuestion.
  test("lib/sideAnswers draws no toast, so the phone's bundle takes it as is", () => {
    const source = readFileSync(new URL("../sideAnswers.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/from ["']sonner["']/);
  });
});
