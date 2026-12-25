import { describe, expect, test } from "bun:test";
import { isAskUserQuestionMenu, parseInteractivePrompt, type InteractivePrompt } from "./interactivePrompt.js";
import { parsePollMessage, pollMenuSteps } from "./pollMessage.js";
import { looksLikePlanMenu, planIntent, planLine, type PlanIntent } from "./planMenu.js";
import { NOT_PLAN_MENUS, PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures.js";

// What the plan card sends. The web's two cards and the phone's card send these
// words and numbers, and older apps and daemons keep sending them, so the daemon
// reads the menu on the screen to find the line that means each one.
const SENT: Record<PlanIntent, Record<string, unknown>> = {
  clear: { __cc_poll: true, keys: ["1"], display: "Start (clear context)" },
  keep: { __cc_poll: true, keys: ["3"], display: "Start (keep context)" },
  changes: { __cc_poll: true, keys: ["4"], text: "tighten the error path", display: "Requested changes" },
};
const poll = (body: Record<string, unknown>) => parsePollMessage(JSON.stringify(body))!;
const screen = (text: string): InteractivePrompt => parseInteractivePrompt(text, true)!;
// `steps`: what is pressed (null when nothing is), `dropped`: why nothing is.
const press = (menu: InteractivePrompt, body: Record<string, unknown>) => {
  const p = poll(body);
  const line = planLine(menu, p);
  if (!line) return { steps: pollMenuSteps(p), dropped: [] as string[] };
  return "refuse" in line ? { steps: null, dropped: [line.refuse] } : { steps: line.steps, dropped: [] as string[] };
};

describe("every plan menu, every intent", () => {
  for (const fixture of PLAN_MENUS) {
    describe(`${fixture.version}: ${fixture.name}`, () => {
      const menu = screen(planPane(fixture.rows));
      test("the pane reads as its own lines", () => {
        expect(menu.options.map((o) => o.label)).toEqual(fixture.rows);
        expect(menu.unnumbered).toBeFalsy();
        expect(isAskUserQuestionMenu(menu)).toBe(false);
      });
      for (const intent of ["clear", "keep", "changes"] as const) {
        const expected = fixture[intent];
        test(`${intent}: ${expected === null ? "presses nothing" : `presses ${expected}`}`, () => {
          const { steps, dropped } = press(menu, SENT[intent]);
          if (expected === null) {
            expect(steps).toBeNull();
            expect(dropped).toEqual([{ clear: "no-clear-line", keep: "no-keep-line", changes: "no-changes-line" }[intent]]);
          } else {
            expect(steps).toEqual([{ key: String(expected) }]);
            expect(dropped).toEqual([]);
          }
        });
      }
    });
  }

  test("what the card sent before this change is wrong on the menus that drew three lines", () => {
    // The bug: "3" is what "Start (keep context)" sends, and on the three-line menus line 3 asks Claude for changes.
    const threeLines = PLAN_MENUS.filter((f) => f.rows.length === 3);
    expect(threeLines.length).toBeGreaterThan(0);
    for (const fixture of threeLines) {
      expect(fixture.rows[3 - 1]).toMatch(/^(?:Tell Claude what to change|No, keep planning)$/);
      expect(fixture.keep).not.toBe(3);
    }
  });
});

describe("the payloads as clients send them", () => {
  const menu = screen(planPane(PLAN_MENUS[5].rows)); // no clear context line: keep 2, changes 3

  test("a card's call id, text and extra fields change nothing", () => {
    expect(press(menu, { ...SENT.keep, tool_use_id: "toolu_1" }).steps).toEqual([{ key: "2" }]);
    expect(press(menu, { ...SENT.changes, tool_use_id: "toolu_1" }).steps).toEqual([{ key: "3" }]);
  });

  test("the card's words decide, not its number", () => {
    expect(press(menu, { __cc_poll: true, keys: ["1"], display: "Start (keep context)" }).steps).toEqual([{ key: "2" }]);
    expect(press(menu, { __cc_poll: true, keys: ["3"], display: "Requested changes", text: "x" }).steps).toEqual([{ key: "3" }]);
  });

  test("the words are read without regard to case or spacing", () => {
    expect(press(menu, { __cc_poll: true, keys: ["3"], display: "  start  (Keep context) " }).steps).toEqual([{ key: "2" }]);
  });

  test("an older client with only numbers means the numbers it always sent, on a plan menu", () => {
    const four = screen(planPane(PLAN_MENUS[0].rows));
    expect(press(four, { __cc_poll: true, keys: ["1"] }).steps).toEqual([{ key: "1" }]);
    expect(press(menu, { __cc_poll: true, keys: ["3"] }).steps).toEqual([{ key: "2" }]);
    expect(press(menu, { __cc_poll: true, keys: ["4"], text: "x" }).steps).toEqual([{ key: "3" }]);
    expect(press(menu, { __cc_poll: true, keys: ["1"] }).dropped).toHaveLength(1); // clear: this menu has no such line
  });

  test("a number no plan card ever sent presses nothing on a plan menu", () => {
    expect(press(menu, { __cc_poll: true, keys: ["2"] })).toEqual({ steps: null, dropped: ["number-alone"] });
  });

  test("planIntent is the one place the intent comes from", () => {
    expect(planIntent(poll(SENT.clear), menu)).toBe("clear");
    expect(planIntent(poll(SENT.keep), menu)).toBe("keep");
    expect(planIntent(poll(SENT.changes), menu)).toBe("changes");
    expect(planIntent(poll({ __cc_poll: true, keys: ["1"], display: "Deploy" }), menu)).toBeNull();
    expect(planIntent(poll({ __cc_poll: true, keys: ["1", "3"], display: "Start (keep context)" }), menu)).toBeNull();
  });
});

describe("what is not a plan answer goes on as it was", () => {
  const planMenu = screen(planPane(PLAN_MENUS[5].rows));

  test("a question menu keeps its own keys, even for an option named like a plan button", () => {
    const question = screen(["Which one?", "❯ 1. Start (keep context)", "  2. Start (clear context)", "  3. Type something.", "  4. Chat about this", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
    expect(isAskUserQuestionMenu(question)).toBe(true);
    const body = { __cc_poll: true, keys: ["2"], display: "Start (clear context)" };
    expect(planLine(question, poll(body))).toBeNull();
  });

  test("a plain option of a plain menu keeps its key", () => {
    const menu = screen("Ship the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel");
    expect(press(menu, { __cc_poll: true, keys: ["2"], display: "Deny" })).toEqual({ steps: [{ key: "2" }], dropped: [] });
    expect(press(menu, { __cc_poll: true, keys: ["1"] })).toEqual({ steps: [{ key: "1" }], dropped: [] });
  });

  test("a menu with no numbers keeps its own path", () => {
    const unnumbered = { ...planMenu, unnumbered: true };
    expect(press(unnumbered, SENT.keep)).toEqual({ steps: [{ key: "3" }], dropped: [] });
  });

  test("steps with more than one key are the poll's own", () => {
    expect(press(planMenu, { __cc_poll: true, keys: ["1", "2"], display: "Start (keep context)" }).steps).toEqual([{ key: "1" }, { key: "2" }]);
  });
});

describe("a dialog that is not the plan menu gets no plan key", () => {
  for (const { name, screen: text } of NOT_PLAN_MENUS) {
    for (const intent of ["clear", "keep", "changes"] as const) {
      test(`${intent} on ${name} presses nothing`, () => {
        const menu = screen(text);
        expect(looksLikePlanMenu(menu)).toBe(false);
        const { steps, dropped } = press(menu, SENT[intent]);
        expect(steps).toBeNull();
        expect(dropped).toHaveLength(1);
      });
    }
    test(`a bare number on ${name} is the poll's own`, () => {
      expect(press(screen(text), { __cc_poll: true, keys: ["1"] })).toEqual({ steps: [{ key: "1" }], dropped: [] });
    });
  }
});

describe("a wording this does not know", () => {
  test("a menu whose lines read as no plan line presses nothing for a plan answer", () => {
    const menu = screen(planPane(["Proceed with the plan", "Proceed and keep what we have", "Give Claude feedback"]));
    for (const intent of ["clear", "keep", "changes"] as const) {
      const { steps, dropped } = press(menu, SENT[intent]);
      expect(steps).toBeNull();
      expect(dropped[0]).toMatch(/^no-(clear|keep|changes)-line$/);
    }
  });

  test("a line counts by how it starts, not by a word inside it", () => {
    const menu = screen(planPane(["Yes, auto-accept edits", "No, never clear context or approve edits manually", "Tell Claude what to change"]));
    expect(press(menu, SENT.clear).steps).toBeNull();
    expect(press(menu, SENT.keep).steps).toBeNull();
  });

  test("a line named twice is not guessed between", () => {
    const menu = screen(planPane(["Yes, manually approve edits", "Yes, manually approve edits", "Tell Claude what to change"]));
    expect(press(menu, SENT.keep)).toEqual({ steps: null, dropped: ["two-lines"] });
    expect(press(menu, SENT.changes).steps).toEqual([{ key: "3" }]);
  });

  test("the older change-request wording needs a plan line beside it", () => {
    const alone = screen(planPane(["Discard the session", "No, keep planning"]));
    expect(press(alone, SENT.changes).steps).toBeNull();
  });
});
