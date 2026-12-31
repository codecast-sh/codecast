import { describe, expect, test } from "bun:test";
import { labelToWriteIn, newlyAsked, typedMenuReply, typedPollAnswer } from "./typedPollAnswer";

// The /model menu as the daemon scraped it (Claude Code, 2026-09-27). Its
// highlight opens on the current model (row 2), not on row 1.
const modelMenu = {
  options: ["Default (recommended)", "Opus 5.5", "Fable 5.1", "Sonnet 5", "Haiku 4.5", "Opus 5", "Fable 5", "Opus 4.8", "Opus 4.7"].map(label => ({ label })),
};
const answer = (prompt: Parameters<typeof typedPollAnswer>[0], text: string) => {
  const out = typedPollAnswer(prompt, text);
  return out ? JSON.parse(out) : null;
};

describe("typedPollAnswer", () => {
  test("a typed 1 picks row 1 of /model, not the first label containing a 1", () => {
    // Regression: "1" matched "Fable 5.1" and was sent as Down,Down,Enter, which
    // from the /model highlight on row 2 landed on Sonnet 5.
    expect(answer(modelMenu, "1")).toEqual({ __cc_poll: true, keys: ["1"], display: "Default (recommended)", typed: "1" });
    expect(answer(modelMenu, " 9 ")).toEqual({ __cc_poll: true, keys: ["9"], display: "Opus 4.7", typed: "9" });
  });

  test("a choice is a number key, never counted arrows", () => {
    expect(answer(modelMenu, "sonnet 5")).toEqual({ __cc_poll: true, keys: ["4"], display: "Sonnet 5", typed: "sonnet 5" });
  });

  test("an exact label beats a label that merely contains the text", () => {
    expect(answer(modelMenu, "Fable 5")?.display).toBe("Fable 5");
    expect(answer(modelMenu, "Opus 5")?.display).toBe("Opus 5");
  });

  test("text that names no option stays a plain message", () => {
    expect(answer(modelMenu, "12")).toBeNull();
    expect(answer(modelMenu, "what does effort mean here?")).toBeNull();
  });

  test("confirmations map to Enter and Escape", () => {
    const confirm = { options: [{ label: "Continue" }, { label: "Cancel" }], isConfirmation: true };
    expect(answer(confirm, "yes")?.keys).toEqual(["Enter"]);
    expect(answer(confirm, "1")?.keys).toEqual(["Enter"]);
    expect(answer(confirm, "esc")?.keys).toEqual(["Escape"]);
    expect(answer(confirm, "maybe later")).toBeNull();
  });

  test("a word inside a label names nothing; the label's opening words do", () => {
    const menu = { options: ["Keep going", "Wait here, then continue later"].map(label => ({ label })) };
    expect(answer(menu, "continue")).toBeNull();
    expect(answer(menu, "wait here")?.display).toBe("Wait here, then continue later");
    expect(answer(modelMenu, "sonnet")?.display).toBe("Sonnet 5");
  });

  test("a limit dialog is never answered by text (2026-10-04: continue armed a day-long wait)", () => {
    const limit = { options: ["Stop and wait for limit to reset", "Wait here, then continue automatically at Oct 5 at 3pm", "Switch to usage credits"].map(label => ({ label })) };
    expect(answer(limit, "continue")).toBeNull();
    expect(answer(limit, "2")).toBeNull();
  });
});

describe("typedMenuReply", () => {
  const question = { options: ["Cap at 2 full suites", "Only the slow-test tier", "Both: cap 2 + slow tier", "Type something.", "Chat about this"].map(label => ({ label })) };
  const reply = (prompt: Parameters<typeof typedMenuReply>[0], text: string) => {
    const out = typedMenuReply(prompt, text);
    return out ? JSON.parse(out) : null;
  };

  test("text that names no option answers the agent's question as free text", () => {
    expect(reply(question, "Sorry typo I meant do all your suggestions")).toEqual({ __cc_poll: true, text: "Sorry typo I meant do all your suggestions" });
    expect(reply(question, "Only the slow-test tier")).toMatchObject({ keys: ["2"] });
  });

  test("the terminal's own dialogs are never answered by text", () => {
    const interstitial = { options: [{ label: "Switch to Opus 4.8" }, { label: "Stay on Fable 5.1" }] };
    expect(reply(interstitial, "please continue")).toBeNull();
    expect(reply({ ...question, isConfirmation: true }, "please continue")).toBeNull();
    expect(reply({ ...question, unnumbered: true }, "please continue")).toBeNull();
  });
});

describe("the question a sync pass found open", () => {
  const ask = (id: string) => ({ toolCalls: [{ id, name: "AskUserQuestion", input: {} }] });
  const done = (toolUseId: string) => ({ toolResults: [{ toolUseId }] });

  test("is the last one with no result in the pass", () => {
    expect(newlyAsked([ask("q1"), done("q1"), ask("q2")], undefined)?.id).toBe("q2");
    expect(newlyAsked([ask("q1"), ask("q2")], undefined)?.id).toBe("q2");
    expect(newlyAsked([ask("q1"), done("q1")], undefined)).toBeNull();
    expect(newlyAsked([{}], undefined)).toBeNull();
  });

  test("takes the place of an earlier question, never of itself or of a menu read off the screen", () => {
    expect(newlyAsked([ask("q2")], { toolUseId: "q1" })?.id).toBe("q2");
    expect(newlyAsked([ask("q2")], { toolUseId: "q2" })).toBeNull();
    expect(newlyAsked([ask("q2")], {})).toBeNull();
  });
});

describe("the call a typed answer answers", () => {
  const menu = { options: ["Red", "Blue", "Type something.", "Chat about this"].map(label => ({ label })) };

  test("an answer typed at a menu the transcript named carries that call, and any other has none", () => {
    expect(answer({ ...menu, toolUseId: "toolu_ask" }, "blue")).toEqual({ __cc_poll: true, keys: ["2"], display: "Blue", typed: "blue", tool_use_id: "toolu_ask" });
    expect(JSON.parse(typedMenuReply({ ...menu, toolUseId: "toolu_ask" }, "neither one")!)).toEqual({ __cc_poll: true, text: "neither one", tool_use_id: "toolu_ask" });
    expect(answer(menu, "blue")).toEqual({ __cc_poll: true, keys: ["2"], display: "Blue", typed: "blue" });
    expect(answer({ ...menu, isConfirmation: true, toolUseId: "toolu_ask" }, "yes")).toMatchObject({ keys: ["Enter"], tool_use_id: "toolu_ask" });
  });
});

describe("the words a typed answer was read from", () => {
  const menu = { options: ["Red", "Blue", "Type something else", "Chat about this"].map(label => ({ label })) };

  test("words that name an option keep their own text beside the option, whole", () => {
    expect(answer(menu, "  BLUE\n")).toMatchObject({ keys: ["2"], display: "Blue", typed: "BLUE" });
    expect(answer({ options: [{ label: "Continue" }, { label: "Cancel" }], isConfirmation: true }, "continue, but wait for the build")).toBeNull();
    expect(answer(menu, "Make the blue header taller and add a footer")).toBeNull();
  });

  test("words that name nothing carry no field of the kind, they are the text itself", () => {
    expect(JSON.parse(typedMenuReply(menu, "neither one")!)).toEqual({ __cc_poll: true, text: "neither one" });
  });
});

describe("an option numbered above 9 on a menu with a write-in row", () => {
  const menu = { options: [...Array.from({ length: 9 }, (_, i) => ({ label: `Option ${i + 1}` })), { label: "A long label that wraps", description: "onto a second row" }, { label: "Write-in..." }] };
  test("is written in whole when the screen wraps it", () => {
    const display = "A long label that wraps onto a second row";
    expect(labelToWriteIn(menu, { keys: ["10"], display })).toBe(display);
    expect(labelToWriteIn(menu, { keys: ["10", "Right", "Enter"], display, multi: true })).toBe(display);
  });
  test("is not written in beside another pick, or where the menu has no such row", () => {
    expect(labelToWriteIn(menu, { keys: ["2", "10", "Right", "Enter"], display: "Option 2, A long label that wraps", multi: true })).toBeNull();
    expect(labelToWriteIn({ options: menu.options.slice(0, 10) }, { keys: ["10"], display: "A long label that wraps" })).toBeNull();
  });
});
