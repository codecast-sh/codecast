import { afterEach, describe, expect, test } from "bun:test";
import { LateAnswerError, lateAnswerNotice } from "./lateAnswer";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";
import { parseInteractivePrompt } from "./interactivePrompt";
import { typedPollAnswer } from "./typedPollAnswer";
import { NOT_PLAN_MENUS, numberedPlan, PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures";

afterEach(cleanupFixtures);

// The plan card's answer through the daemon's own delivery path: the pane is a
// plan menu of some Claude Code version, the payload is what the clients send,
// and what lands is the key of the line that says it (planMenu.ts).
const SENT = {
  clear: { __cc_poll: true, keys: ["1"], display: "Start (clear context)" },
  keep: { __cc_poll: true, keys: ["3"], display: "Start (keep context)" },
  changes: { __cc_poll: true, keys: ["4"], text: "tighten the error path", display: "Requested changes" },
} as const;

async function answer(screen: string, body: object) {
  const f = fixture();
  f.state.menu = screen;
  await expect(f.deliver(JSON.stringify(body), "answer")).resolves.toBe(true);
  return f.events.filter((event: string) => event !== "paste");
}

/** The answer is refused: nothing is pressed or typed, and the refusal says why. */
async function refused(screen: string, body: object): Promise<LateAnswerError> {
  const f = fixture();
  f.state.menu = screen;
  const err = await f.deliver(JSON.stringify(body), "answer").then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(LateAnswerError);
  expect(f.events).toEqual([]);
  return err as LateAnswerError;
}

const NO_LINE = { clear: "no-clear-line", keep: "no-keep-line", changes: "no-changes-line" } as const;

describe("the plan card's answer lands on the line that says it", () => {
  for (const menu of PLAN_MENUS) {
    for (const intent of ["clear", "keep", "changes"] as const) {
      // Clearing the context also loosens permissions on every build, so that button starts with manual approval too.
      const key = intent === "changes" ? menu.changes : menu.keep;
      test(`${menu.version} ${menu.name}: ${intent} presses ${key}`, async () => {
        const events = await answer(planPane(menu.rows), SENT[intent]);
        // Request changes types its words after the key and submits them.
        expect(events).toEqual(intent === "changes" ? [String(key), "Enter"] : [String(key)]);
      }, 30_000); // loads the delivery path: 5 s is not enough on a busy machine
    }
  }
});

describe("a plan answer reaches no other dialog", () => {
  for (const { name, screen } of NOT_PLAN_MENUS) {
    for (const intent of ["clear", "keep", "changes"] as const) {
      test(`${intent} on ${name} is refused, nothing pressed`, async () => {
        expect((await refused(screen, SENT[intent])).reason).toBe(NO_LINE[intent]);
      }, 30_000);
    }
  }
});

describe("a plan answer that cannot be told from another line is refused", () => {
  test("two lines that approve by hand: neither is guessed", async () => {
    const rows = ["Yes, manually approve edits", "Yes, manually approve edits", "Tell Claude what to change"];
    expect((await refused(planPane(rows), SENT.keep)).reason).toBe("two-lines");
    expect((await refused(planPane(rows), SENT.clear)).reason).toBe("no-clear-line");
  }, 30_000);
  test("a menu whose first lines have scrolled away", async () => {
    const lines = planPane(["Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"], 1).split("\n");
    const cut = lines.slice(lines.findIndex((l) => l.includes("2. Yes, manually"))).join("\n");
    for (const body of Object.values(SENT)) expect((await refused(cut, body)).reason).toBe("menu-unread");
  }, 30_000);
  // The same menu answered in its own words: a card the daemon read off the screen sends a line's label with its place in
  // the list, and so does a typed reply. "Yes, manually approve edits" pressed "1" here, which is the bypass line.
  test("a menu whose first line has scrolled away, answered by a line's own words", async () => {
    const rows = ["Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session", "Yes, manually approve edits", "Tell Claude what to change"];
    for (const cursor of [1, 2]) {
      const lines = planPane(rows, cursor).split("\n");
      const cut = lines.slice(lines.findIndex((l) => l.includes("2. Yes, manually"))).join("\n");
      const menu = parseInteractivePrompt(cut, true)!;
      expect(menu.options.map((o) => o.label)).toEqual(rows.slice(1));
      const bodies = [
        ...menu.options.map((o, i) => ({ __cc_poll: true, keys: [String(i + 1)], display: o.label })),
        ...["Yes, manually approve edits", "Tell Claude what to change", "2", "3"].map((typed) => JSON.parse(typedPollAnswer(menu, typed)!)),
      ];
      for (const body of bodies) expect((await refused(cut, body)).reason).toBe("menu-unread");
    }
  }, 30_000);
  test("a number alone on a plan menu names no line", async () => {
    const err = await refused(planPane(PLAN_MENUS[0].rows), { __cc_poll: true, keys: ["2"] });
    expect(err.reason).toBe("number-alone");
  }, 30_000);
});

describe("what the person reads when the answer is refused", () => {
  test("a change request keeps its words and the call, and says no key was pressed", async () => {
    const err = await refused(NOT_PLAN_MENUS[0].screen, { ...SENT.changes, tool_use_id: "toolu_plan1" });
    const notice = lateAnswerNotice(err);
    expect(notice).toContain('Your answer "Requested changes" was not sent: Claude\'s menu has no line that asks for changes. No key was pressed.');
    expect(notice).not.toContain("came too late");
    expect(notice).toContain("tighten the error path");
    expect(notice).toContain("toolu_plan1");
  }, 30_000);
  test("a clear answer says the menu has no line that clears the context, and keeps no words", async () => {
    const err = await refused(NOT_PLAN_MENUS[0].screen, SENT.clear);
    expect(lateAnswerNotice(err)).toContain('Your answer "Start (clear context)" was not sent: Claude\'s menu has no line that clears the context. No key was pressed.');
    expect(lateAnswerNotice(err)).not.toContain("kept so you can send it again");
  }, 30_000);
});

test("a question menu's own option still lands by its number", async () => {
  const screen = "Which one?\n❯ 1. Alpha\n  2. Bravo\n  3. Type something.\n  4. Chat about this\nEnter to select · ↑/↓ to navigate · Esc to cancel";
  expect(await answer(screen, { __cc_poll: true, keys: ["2"], display: "Bravo" })).toEqual(["2"]);
}, 30_000);

test("the person hears that the context was kept, after the key and only for the button that asked to clear it", async () => {
  const f = fixture();
  f.state.menu = planPane(["Yes, clear context (12% used) and bypass permissions", "Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"], 0, numberedPlan(9));
  await expect(f.deliver(JSON.stringify(SENT.clear), "answer")).resolves.toBe(true);
  expect(f.contextKept).toEqual([{ conversationId: "conv", kept: "loosens-permissions", pressed: ["3"] }]);
  for (const body of [SENT.keep, SENT.changes]) {
    const other = fixture();
    other.state.menu = planPane(PLAN_MENUS[0].rows);
    await other.deliver(JSON.stringify(body), "answer");
    expect(other.contextKept).toEqual([]);
  }
}, 30_000);

describe("an answer in the menu's own words", () => {
  const own = (menu: string, label: string, key: string) => answer(menu, { __cc_poll: true, keys: [key], display: label });
  test("presses the line it names, though the card that sent it had counted the plan's steps too", async () => {
    const pane = planPane(["Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"], 0, numberedPlan(9));
    expect(await own(pane, "Yes, manually approve edits", "11")).toEqual(["2"]);
    expect(await own(pane, "Yes, manually approve edits", "2")).toEqual(["2"]);
  }, 30_000);
  test("typed at a question whose first options are cut off, it picks the option it names", async () => {
    const cut = "  2. Blue\n❯ 3. Green\n  4. Type something.\n  5. Chat about this\nEnter to select · ↑/↓ to navigate · Esc to cancel";
    const typed = JSON.parse(typedPollAnswer(parseInteractivePrompt(cut, true)!, "green")!);
    expect(await answer(cut, typed)).toEqual(["3"]);
    // One converted before the numbers were known carries the option's place, which is another option's number.
    expect(await answer(cut, { ...typed, keys: ["2"] })).toEqual(["3"]);
    // The question's card knows the question itself, so its number stands.
    expect(await answer(cut, { __cc_poll: true, keys: ["3"], display: "Green" })).toEqual(["3"]);
  }, 30_000);
  test("on a permission prompt that is cut off, No is not the line that stops asking", async () => {
    const cut = "   2. Yes, and don't ask again for: rm -rf build\n ❯ 3. No, and tell Claude what to do differently (esc)";
    const no = "No, and tell Claude what to do differently (esc)";
    expect(await own(cut, no, "2")).toEqual(["3"]);
    expect(await answer(cut, JSON.parse(typedPollAnswer(parseInteractivePrompt(cut, true)!, "3")!))).toEqual(["3"]);
    expect((await refused(cut, { __cc_poll: true, keys: ["1"] })).reason).toBe("menu-unread");
  }, 30_000);
});

// Any answer to a plan menu read whole presses the one line it names, or nothing. The first line loosens
// permissions on every build, and it is what "yes", a bare 1 and Enter all came down to.
describe("an answer names one line, or nothing is pressed", () => {
  const BYPASS = ["Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"];
  const CLEAR = ["Yes, clear context (12% used) and bypass permissions", "Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"];

  /** A message the person typed while the daemon's card for `card` was open, delivered onto `live`. */
  async function type(text: string, live: string[] | string, card = typeof live === "string" ? live : planPane(live)) {
    const f = fixture();
    const prompt = parseInteractivePrompt(card, true)!;
    const [session] = f.pendingInteractivePrompts.keys();
    f.pendingInteractivePrompts.set(session, { timestamp: 0, options: prompt.options, misnumbered: prompt.misnumbered });
    f.state.menu = typeof live === "string" ? live : planPane(live);
    const err = await f.deliver(text, "typed").then(() => null, (e: unknown) => e as LateAnswerError);
    return { pressed: f.events, delivered: !err, reason: err?.reason, notice: err instanceof LateAnswerError ? lateAnswerNotice(err) : null };
  }

  test("a typed yes", async () => {
    for (const rows of [BYPASS, CLEAR, ...PLAN_MENUS.map((m) => m.rows)]) {
      for (const yes of ["yes", "Yes", " yes "]) expect(await type(yes, rows)).toMatchObject({ pressed: [], reason: "not-a-line" });
    }
    const { notice } = await type("yes", BYPASS);
    expect(notice).toContain("Your message was not sent: a typed answer to Claude's plan menu has to be one whole line of it, or that line's number. No key was pressed.");
    expect(notice).toContain("kept so you can send it again");
  }, 30_000);

  test("a yes typed for a permission prompt, on a plan menu that opened since", async () => {
    expect(await type("yes", BYPASS, NOT_PLAN_MENUS[0].screen)).toMatchObject({ pressed: [], reason: "not-a-line" });
    expect(await type("1", BYPASS, NOT_PLAN_MENUS[0].screen)).toMatchObject({ pressed: [], reason: "not-a-line" });
  }, 30_000);

  test("a label that is not on the menu, whatever key it came with", async () => {
    for (const keys of [["1"], ["2"], ["Enter"], ["Down", "Enter"], ["1", "2"]]) {
      for (const rows of [BYPASS, CLEAR]) expect((await refused(planPane(rows), { __cc_poll: true, keys, display: "Yes" })).reason).toBe("no-such-line");
    }
    expect((await refused(planPane(BYPASS), { __cc_poll: true, keys: ["Enter"], display: "Continue" })).reason).toBe("no-such-line");
    expect((await refused(planPane(BYPASS), { __cc_poll: true, keys: ["Enter"] })).reason).toBe("no-such-line");
  }, 30_000);

  test("a line that is on the menu twice", async () => {
    const twice = ["Yes, and bypass permissions", "Yes, manually approve edits", "Yes, manually approve edits", "Tell Claude what to change"];
    for (const key of ["1", "2", "3"]) expect((await refused(planPane(twice), { __cc_poll: true, keys: [key], display: "Yes, manually approve edits" })).reason).toBe("two-lines");
    expect(await type("Yes, manually approve edits", twice)).toMatchObject({ pressed: [], reason: "two-lines" });
  }, 30_000);

  const AUTO = ["Yes, auto-accept edits", "Yes, manually approve edits", "Tell Claude what to change"];

  // Each holds a line's words, or opens one, and says something else or something more.
  const MORE_THAN_A_LINE = [
    "Don't pick yes, auto-accept edits. I want to approve each one",
    "Yes, auto-accept edits, but don't touch the migration",
    "Yes, manually approve edits, but skip step 3",
    "Tell Claude what to change: keep the old column",
    "not yes, auto-accept edits",
    "Never choose Yes, and bypass permissions",
    "anything except yes, auto-accept edits",
    "What does \"Yes, auto-accept edits\" do?",
    "\"Yes, manually approve edits\"",
    "'yes, auto-accept edits'",
    "> Yes, auto-accept edits\nno, not this one",
    "Yes, auto-accept edits\nYes, manually approve edits",
    "Yes, auto-accept edits if the tests pass",
    "Yes, auto-accept edits?",
    "Yes, auto-accept edits.",
    "1. Yes, auto-accept edits",
    "yes, auto-accept edits yes, auto-accept edits",
    "Yes, manually",
    "yes, clear context",
    "yes, and",
    "tell claude",
    "1 but not the migration",
    "1.",
    "1, 2",
    "1\n2",
    "-1",
    "01",
    "9",
    "...",
    "?!",
    "y",
    "ok",
    "no",
    "Yes, auto\u2011accept edits",
    "`Yes, and bypass permissions`",
  ];
  for (const [name, rows] of [["auto-accept", AUTO], ["bypass", BYPASS], ["clear context", CLEAR]] as const) {
    test(`words that are more, less or other than a line, on the ${name} menu`, async () => {
      for (const text of MORE_THAN_A_LINE) {
        const got = await type(text, [...rows]);
        expect({ text, pressed: got.pressed }).toEqual({ text, pressed: [] });
        // Refused with the person's words, or held on the menu as any message is: never counted as delivered.
        expect({ text, delivered: got.delivered }).toEqual({ text, delivered: false });
        if (got.notice) expect(got.notice).toContain(text);
      }
    }, 30_000);
  }

  test("the same words typed into the text box of a card", async () => {
    for (const text of MORE_THAN_A_LINE.slice(0, 5)) {
      const f = fixture();
      f.state.menu = planPane(AUTO);
      const sent = await f.deliver(JSON.stringify({ __cc_poll: true, text }), "answer").catch(() => false);
      expect({ text, sent, events: f.events }).toEqual({ text, sent: false, events: [] });
    }
  }, 30_000);

  test("a line in the person's own case and spacing, with the share of context it showed then", async () => {
    expect(await type("yes, manually approve edits", CLEAR)).toMatchObject({ pressed: ["3"], delivered: true });
    expect(await type("  YES,  auto-accept   edits ", AUTO)).toMatchObject({ pressed: ["1"], delivered: true });
    expect(await type("tell claude what to change", BYPASS)).toMatchObject({ pressed: ["3"], delivered: true });
    expect(await type("Yes, clear context (9% used) and bypass permissions", CLEAR)).toMatchObject({ pressed: ["1"], delivered: true });
    expect(await type("yes, clear context and bypass permissions", CLEAR)).toMatchObject({ pressed: ["1"], delivered: true });
  }, 30_000);

  test("a line that wraps in a narrow window is the line with its second row", async () => {
    const narrow = planPane(CLEAR).replace("used) and bypass permissions", "used) and\n      bypass permissions");
    expect(await type("Yes, clear context (12% used) and", narrow)).toMatchObject({ pressed: [], reason: "not-a-line" });
    expect(await type("Yes, clear context (12% used) and bypass permissions", narrow)).toMatchObject({ pressed: ["1"], delivered: true });
  }, 30_000);

  test("every line of every menu Claude Code has drawn, typed whole", async () => {
    for (const { rows } of PLAN_MENUS) {
      for (const [i, row] of rows.entries()) expect({ row, pressed: (await type(row, rows)).pressed }).toEqual({ row, pressed: [String(i + 1)] });
    }
  }, 30_000);

  test("the person's own choice of a line stands: its number, all of its words, or its row on the card", async () => {
    expect(await type("2", BYPASS)).toMatchObject({ pressed: ["2"], reason: undefined });
    expect(await type("yes, and bypass permissions", BYPASS)).toMatchObject({ pressed: ["1"], reason: undefined });
    expect(await answer(planPane(CLEAR), { __cc_poll: true, keys: ["1"], display: CLEAR[0] })).toEqual(["1"]);
  }, 30_000);
});
