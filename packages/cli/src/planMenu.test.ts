import { describe, expect, test } from "bun:test";
import { isAskUserQuestionMenu, parseInteractivePrompt, type InteractivePrompt } from "./interactivePrompt.js";
import { parsePollMessage, pollMenuSteps, type PollMessage } from "./pollMessage.js";
import { looksLikePlanMenu, planIntent, planLine, tellContextKept, type PlanIntent } from "./planMenu.js";
import { NOT_PLAN_MENUS, numberedPlan, PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures.js";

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
        // Clearing the context also loosens permissions on every build, so that button starts with manual approval too.
        const expected = intent === "changes" ? fixture.changes : fixture.keep;
        test(`${intent}: presses ${expected}`, () => {
          expect(press(menu, SENT[intent])).toEqual({ steps: [{ key: String(expected) }], dropped: [] });
        });
      }
      test("only the clear button reports the context kept, and why", () => {
        expect(planLine(menu, poll(SENT.clear))).toMatchObject({ kept: fixture.clear === null ? "no-line" : "loosens-permissions" });
        expect(planLine(menu, poll(SENT.keep))).not.toHaveProperty("kept");
        expect(planLine(menu, poll(SENT.changes))).not.toHaveProperty("kept");
      });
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
    expect(press(four, { __cc_poll: true, keys: ["1"] }).steps).toEqual([{ key: "3" }]); // clear: started with manual approval
    expect(press(menu, { __cc_poll: true, keys: ["3"] }).steps).toEqual([{ key: "2" }]);
    expect(press(menu, { __cc_poll: true, keys: ["4"], text: "x" }).steps).toEqual([{ key: "3" }]);
    expect(press(menu, { __cc_poll: true, keys: ["1"] }).steps).toEqual([{ key: "2" }]);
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

  test("a question's own option is picked, even one named like a plan button", () => {
    const question = screen(["Which one?", "❯ 1. Start (keep context)", "  2. Start (clear context)", "  3. Type something.", "  4. Chat about this", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
    expect(isAskUserQuestionMenu(question)).toBe(true);
    const body = { __cc_poll: true, keys: ["2"], display: "Start (clear context)" };
    expect(planLine(question, poll(body))).toEqual({ steps: [{ key: "2" }] });
  });

  test("a plain option of a plain menu keeps its key", () => {
    const menu = screen("Ship the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel");
    expect(press(menu, { __cc_poll: true, keys: ["2"], display: "Deny" })).toEqual({ steps: [{ key: "2" }], dropped: [] });
    expect(press(menu, { __cc_poll: true, keys: ["1"] })).toEqual({ steps: [{ key: "1" }], dropped: [] });
  });

  test("a menu with no numbers keeps its own path", () => {
    const unnumbered = { ...planMenu, unnumbered: true };
    expect(press(unnumbered, SENT.keep)).toEqual({ steps: [{ key: "3" }], dropped: [] });
    // Escape is Cancel on such a list, so the Cancel of a confirmation that has gone is not pressed on it.
    expect(press(unnumbered, { __cc_poll: true, keys: ["Escape"], display: "Cancel (cancel)" })).toEqual({ steps: null, dropped: ["no-such-line"] });
    expect(press(unnumbered, { __cc_poll: true, keys: ["Escape"] })).toEqual({ steps: [{ key: "Escape" }], dropped: [] });
  });

  test("steps with more than one key belong to a question's form: any other menu takes one, and refuses them", () => {
    const two = { __cc_poll: true, keys: ["1", "2"], display: "Start (keep context)" };
    expect(press(screen("Ship the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel"), two)).toEqual({ steps: null, dropped: ["no-such-line"] });
    expect(press(planMenu, two)).toEqual({ steps: null, dropped: ["no-such-line"] });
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

// A plan that fills the window scrolls, and its numbered steps end up right above the menu. They were read as more
// options, and "Start (keep context)" pressed "11" or "12": the terminal took the "1", which turned bypass permissions on.
describe("a plan in numbered steps never shifts the key", () => {
  const BYPASS = "Yes, and bypass permissions";
  const menus = [
    { name: "three lines, bypass offered", rows: [BYPASS, "Yes, manually approve edits", "Tell Claude what to change"], keep: "2", changes: "3" },
    { name: "three lines, auto mode", rows: ["Yes, and use auto mode", "Yes, manually approve edits", "Tell Claude what to change"], keep: "2", changes: "3" },
    { name: "four lines, bypass offered", rows: ["Yes, clear context (12% used) and bypass permissions", BYPASS, "Yes, manually approve edits", "Tell Claude what to change"], keep: "3", changes: "4" },
  ];
  // What tmux shows of a plan that Claude scrolls: the steps, a rule or nothing, the question or nothing, the menu.
  const layouts = [
    { name: "whole", cut: (pane: string) => pane },
    { name: "no rule or question between", cut: (pane: string) => pane.split("\n").filter((l) => !/^╌|Would you like/.test(l)).join("\n") },
    { name: "nothing between", cut: (pane: string) => pane.split("\n").filter((l) => l.trim() && !/^╌|Would you like/.test(l)).join("\n") },
  ];
  for (const { name, rows, keep, changes } of menus) {
    for (const steps of [1, 2, 3, 9, 12, 45]) {
      for (const layout of layouts) {
        test(`${name}, ${steps} steps, ${layout.name}: the right line at every window height, or none`, () => {
          for (let cursor = 0; cursor < rows.length; cursor++) {
            const lines = layout.cut(planPane(rows, cursor, numberedPlan(steps))).split("\n");
            for (let height = 1; height <= lines.length; height++) {
              const menu = parseInteractivePrompt(lines.slice(-height).join("\n"), true);
              if (!menu) continue;
              const whole = lines.slice(-height).some((l) => l.includes(`1. ${rows[0]}`));
              for (const [body, key] of [[SENT.keep, keep], [SENT.clear, keep], [SENT.changes, changes]] as const) {
                const got = press(menu, body);
                expect({ cursor, height, got }).toEqual({ cursor, height, got: whole ? { steps: [{ key }], dropped: [] } : { steps: null, dropped: ["menu-unread"] } });
              }
            }
          }
        });
      }
    }
  }

  test("the card shows the menu's own lines, not the plan's steps", () => {
    const pane = layouts[2].cut(planPane(menus[2].rows, 0, numberedPlan(9)));
    expect(screen(pane).options.map((o) => o.label)).toEqual(menus[2].rows);
    expect(screen(pane)).not.toHaveProperty("misnumbered");
  });

  test("rows whose cursor is not in view are not taken for a whole menu", () => {
    const pane = [...numberedPlan(4), ...menus[0].rows.map((row, i) => `   ${i + 1}. ${row}`), "Enter to select · Esc to cancel"].join("\n");
    expect(press(screen(pane), SENT.keep)).toEqual({ steps: null, dropped: ["menu-unread"] });
  });
});

describe("a line that wraps in a narrow window", () => {
  test("is read to its end", () => {
    const pane = ["Would you like to proceed?", " ❯ 1. Yes, clear context", "      and bypass", "      permissions", "   2. Yes, manually", "      approve edits", "   3. Tell Claude what to change"].join("\n");
    expect(planLine(screen(pane), poll(SENT.clear))).toEqual({ steps: [{ key: "2" }], kept: "loosens-permissions" });
    expect(press(screen(pane), SENT.keep).steps).toEqual([{ key: "2" }]);
  });
  test("and the last line is read whole where it wraps", () => {
    const pane = ["Would you like to proceed?", " ❯ 1. Yes, and bypass permissions", "   2. Yes, manually approve edits", "   3. Tell Claude what to", "      change"].join("\n");
    expect(planLine(screen(pane), poll(SENT.clear))).toEqual({ steps: [{ key: "2" }], kept: "no-line" });
    expect(press(screen(pane), SENT.changes).steps?.[0].key).toBe("3");
  });
  test("and one cut off before it names its permissions is not pressed as a plain clear", () => {
    for (const cut of ["Yes, clear context (12% used) and…", "Yes, clear context (12% used) and", "Yes, clear context…", "Yes, clear context (and bypass permissions)"]) {
      expect(planLine(screen(planPane([cut, "Yes, manually approve edits", "Tell Claude what to change"])), poll(SENT.clear))).toEqual({ steps: [{ key: "2" }], kept: "loosens-permissions" });
    }
  });
});

describe("start, clear context", () => {
  test("presses a line that only clears the context", () => {
    for (const line of ["Yes, clear context", "Yes, clear context (12% used)", "Yes, clear context (12% used) and manually approve edits"]) {
      const menu = screen(planPane(["Yes, auto-accept edits", line, "Yes, manually approve edits", "Tell Claude what to change"]));
      expect(planLine(menu, poll(SENT.clear))).toEqual({ steps: [{ key: "2" }] });
    }
  });
  test("starts with manual approval only where every line is one we know", () => {
    const menu = screen(planPane(["Yes, wipe the session and continue", "Yes, manually approve edits", "Tell Claude what to change"]));
    expect(press(menu, SENT.clear)).toEqual({ steps: null, dropped: ["no-clear-line"] });
    expect(press(menu, SENT.keep).steps).toEqual([{ key: "2" }]);
  });
  test("tells the person the context was kept, and a row that fails to save does not send the answer again", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const logs: string[] = [];
    await tellContextKept({ addMessage: async (m) => { rows.push(m); } }, "conv", "loosens-permissions", (l) => { logs.push(l); });
    expect(rows).toMatchObject([{ conversationId: "conv", role: "system", subtype: "plan_context_kept", content: "The plan started, but the context was kept: on Claude's menu, clearing it also lets Claude work without asking you. Claude asks before each edit." }]);
    await tellContextKept({ addMessage: async () => { throw new Error("offline"); } }, "conv", "no-line", (l) => { logs.push(l); });
    expect(logs.at(-1)).toContain("could not save that row: Error: offline");
  });
});

test("a menu of more than nine lines gets no plan key: a two digit number would press its first digit", () => {
  const rows = ["Yes, and bypass permissions", ...Array.from({ length: 9 }, (_, i) => `Extra line ${i + 1}`), "Yes, manually approve edits", "Tell Claude what to change"];
  const menu = screen(planPane(rows));
  expect(menu.options).toHaveLength(12);
  for (const body of Object.values(SENT)) expect(press(menu, body)).toEqual({ steps: null, dropped: ["menu-unread"] });
  expect(press(menu, { __cc_poll: true, keys: ["11"], display: "Yes, manually approve edits" })).toEqual({ steps: null, dropped: ["menu-unread"] });
  expect(press(menu, { __cc_poll: true, keys: ["11"] }).steps).toBeNull();
});

describe("a card whose question the late check found waiting", () => {
  const menu = screen(["Which environment?", "", "❯ 1. Production", "  2. Staging", "  3. Type something.", "  4. Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"].join("\n"));
  const form = (keys: string[], display: string, multi = false): PollMessage => ({ keys, display, ...(multi ? { multi } : {}) });
  test("is trusted for one pick, also at a question that takes several", () => {
    for (const one of [form(["1"], "Lint"), form(["1", "Right", "Enter"], "Lint", true)]) {
      expect(planLine(menu, one)).toEqual({ refuse: "no-such-line" });
      expect(planLine(menu, one, true)).toBeNull();
    }
  });
  test("is not trusted for a form, whose first question may be answered by now", () => {
    for (const several of [form(["1", "Right", "2", "Enter"], "Lint, Staging", true), form(["1", "2", "Right", "Enter"], "Blue, Lint", true), form(["1", "Right", "1", "Right", "Enter"], "Lint, Ham", true), form(["1", "2", "Enter"], "Lint, Staging")]) {
      expect({ keys: several.keys, line: planLine(menu, several, true) }).toEqual({ keys: several.keys, line: { refuse: "no-such-line" } });
    }
  });
});
