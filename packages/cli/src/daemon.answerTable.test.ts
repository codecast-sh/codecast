import { afterEach, describe, expect, test } from "bun:test";
import { parseInteractivePrompt } from "./interactivePrompt";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";
import { NOT_PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures";

// Every kind of answer against every kind of screen, through the daemon's own delivery. An answer with words presses the
// one line on screen that says them, whatever number it came with; a number counts only for an answer without words.
afterEach(cleanupFixtures);

const FOOTER = "Enter to select · ↑/↓ to navigate · Esc to cancel";
const from = (pane: string, row: string) => { const lines = pane.split("\n"); return lines.slice(lines.findIndex((l) => l.includes(row))).join("\n"); };
const plan3 = planPane(["Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"], 1);
const question = ["Which store?", "", "  1. Postgres (Recommended)", "     Runs already.", "❯ 2. DuckDB", "     One file.", "  3. Type something.", "  4. Chat about this", "", FOOTER].join("\n");

/** The columns of the table. */
const SCREENS: Record<string, string | null> = {
  plan3,
  plan4: planPane(["Yes, clear context (12% used) and bypass permissions", "Yes, and bypass permissions", "Yes, manually approve edits", "Tell Claude what to change"]),
  planCut: from(plan3, "2. Yes, manually"),
  bash: NOT_PLAN_MENUS[0].screen,
  edit: NOT_PLAN_MENUS[1].screen,
  trust: ["Quick safety check", "", " Do you trust this folder?", "", " ❯ 1. Yes, I trust this folder", "   2. No, exit", "", " Enter to confirm · Esc to cancel"].join("\n"),
  question,
  questCut: from(question, "2. DuckDB"),
  several: ["Pick toppings", "", "❯ 1. [ ] Ham", "  2. [ ] Olives", "  3. [ ] Onion", "  4. [ ] Type something.", "     Submit", "  5. Chat about this", "", FOOTER].join("\n"),
  preview: ["Which disk plan?", "", "❯ 1. Grow the volume      ┌──────────┐", "    (Recommended)         │ Railway  │", "  2. Go now, watch disk,  │ -> 400GB │", "    abort if needed       └──────────┘", "", "Notes: press n to add notes", "", "Chat about this", FOOTER].join("\n"),
  confirm: "Confirm deployment\nPress Enter to continue · Esc to cancel",
  none: null,
};

const card = (keys: string[], display?: string, more: object = {}) => JSON.stringify({ __cc_poll: true, keys, ...(display === undefined ? {} : { display }), ...more });
/** Words a person typed while the daemon's card for `on` was open. */
const typed = (text: string, on: string) => ({ text, on });

/** The rows of the table. */
const ANSWERS: Record<string, string | ReturnType<typeof typed>> = {
  "button: start, clear context": card(["1"], "Start (clear context)"),
  "button: start, keep context": card(["3"], "Start (keep context)"),
  "button: request changes": card(["4"], "Requested changes", { text: "use bun" }),
  "card: plan, bypass": card(["1"], "Yes, and bypass permissions"),
  "card: plan, manual": card(["2"], "Yes, manually approve edits"),
  "card: plan, change": card(["3"], "Tell Claude what to change"),
  "card: Yes": card(["1"], "Yes"),
  "card: don't ask again": card(["2"], "Yes, and don't ask again for: rm -rf build"),
  "card: allow all edits": card(["2"], "Yes, allow all edits during this session (shift+tab)"),
  "card: No": card(["3"], "No, and tell Claude what to do differently (esc)"),
  "card: trust": card(["1"], "Yes, I trust this folder"),
  "card: Postgres": card(["1"], "Postgres"),
  "card: DuckDB": card(["2"], "DuckDB"),
  "card: preview, option 1": card(["1"], "Grow the volume"),
  "card: preview, option 2": card(["2"], "Go now, watch disk, abort if needed"),
  "card: Onion and Ham": card(["1", "3", "Right", "Enter"], "Onion, Ham", { multi: true }),
  "card: Olives alone": card(["2", "Right", "Enter"], "Olives", { multi: true }),
  "card: two questions": card(["2", "1", "Enter"], "DuckDB, Blue"),
  "card: questions from Yes": card(["1", "2", "Enter"], "Yes, Blue"),
  "card: Continue": card(["Enter"], "Continue (continue)"),
  "card: Cancel": card(["Escape"], "Cancel (cancel)"),
  "old button: implement": card(["1"], "Start implementing"),
  "old button: adjust": card(["4"], "Adjust plan", { text: "adjust the plan" }),
  "typed: manual line": typed("yes, manually approve edits", "plan3"),
  "typed: yes, at bash": typed("yes", "bash"),
  "typed: yes, at a plan": typed("yes", "plan3"),
  "typed: yes, at confirm": typed("yes", "confirm"),
  "typed: no, at bash": typed("no", "bash"),
  "typed: duckdb": typed("duckdb", "question"),
  "typed: a sentence": typed("DuckDB, but keep a backup", "question"),
  "typed: 1, at a plan": typed("1", "plan3"),
  "typed: 2, at a plan": typed("2", "plan3"),
  "typed: 1, at bash": typed("1", "bash"),
  "typed: 2, at a question": typed("2", "question"),
  "key 1": card(["1"]),
  "key 2": card(["2"]),
  "key 3": card(["3"]),
  "key 4": card(["4"]),
  "key Enter": card(["Enter"]),
  "key Escape": card(["Escape"]),
};

// A key or keys: pressed. x: nothing is pressed and the person is told why. held: nothing is pressed, and the message
// waits until the menu is gone. text: goes to the agent as the person's words, past a menu by Escape. -: dropped.
const TABLE = `
answer                       | plan3  | plan4  | planCut | bash  | edit  | trust | question | questCut | several       | preview | confirm | none
button: start, clear context | 2      | 3      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
button: start, keep context  | 2      | 3      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
button: request changes      | 3 text | 4 text | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
card: plan, bypass           | 1      | 2      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
card: plan, manual           | 2      | 3      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
card: plan, change           | 3      | 4      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
card: Yes                    | x      | x      | x       | 1     | 1     | x     | x        | x        | x             | x       | x       | -
card: don't ask again        | x      | x      | x       | 2     | x     | x     | x        | x        | x             | x       | x       | -
card: allow all edits        | x      | x      | x       | x     | 2     | x     | x        | x        | x             | x       | x       | -
card: No                     | x      | x      | x       | 3     | 3     | x     | x        | x        | x             | x       | x       | -
card: trust                  | x      | x      | x       | x     | x     | 1     | x        | x        | x             | x       | x       | -
card: Postgres               | x      | x      | x       | x     | x     | x     | 1        | x        | x             | x       | x       | -
card: DuckDB                 | x      | x      | x       | x     | x     | x     | 2        | 2        | x             | x       | x       | -
card: preview, option 1      | x      | x      | x       | x     | x     | x     | x        | x        | x             | 1       | x       | -
card: preview, option 2      | x      | x      | x       | x     | x     | x     | x        | x        | x             | 2       | x       | -
card: Onion and Ham          | x      | x      | x       | x     | x     | x     | x        | x        | 1 3 Right Enter | x     | x       | -
card: Olives alone           | x      | x      | x       | x     | x     | x     | x        | x        | 2 Right Enter | x       | x       | -
card: two questions          | x      | x      | x       | x     | x     | x     | 2 1 Enter | 2 1 Enter | x           | x       | x       | -
card: questions from Yes     | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
card: Continue               | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | Enter   | -
card: Cancel                 | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | Escape  | -
old button: implement        | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | -
old button: adjust           | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
typed: manual line           | 2      | 3      | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
typed: yes, at bash          | x      | x      | x       | 1     | 1     | x     | x        | x        | x             | x       | x       | text
typed: yes, at a plan        | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
typed: yes, at confirm       | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | Enter   | text
typed: no, at bash           | x      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
typed: duckdb                | x      | x      | x       | x     | x     | x     | 2        | 2        | x             | x       | x       | text
typed: a sentence            | held   | held   | held    | held  | held  | held  | text     | text     | text          | text    | held    | text
typed: 1, at a plan          | 1      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
typed: 2, at a plan          | 2      | x      | x       | x     | x     | x     | x        | x        | x             | x       | x       | text
typed: 1, at bash            | x      | x      | x       | 1     | 1     | x     | x        | x        | x             | x       | x       | text
typed: 2, at a question      | x      | x      | x       | x     | x     | x     | 2        | 2        | x             | x       | x       | text
key 1                        | 2      | 3      | x       | 1     | 1     | 1     | 1        | 1        | 1             | 1       | 1       | -
key 2                        | x      | x      | x       | 2     | 2     | 2     | 2        | 2        | 2             | 2       | 2       | -
key 3                        | 2      | 3      | x       | 3     | 3     | 3     | 3        | 3        | 3             | 3       | 3       | -
key 4                        | 3      | 4      | x       | 4     | 4     | 4     | 4        | 4        | 4             | 4       | 4       | -
key Enter                    | x      | x      | x       | Enter | Enter | Enter | Enter    | Enter    | Enter         | Enter   | Enter   | -
key Escape                   | x      | x      | x       | Escape | Escape | Escape | Escape | Escape  | Escape        | Escape  | Escape  | -
`;

async function send(body: string, screen: string | null, card?: string): Promise<string> {
  const f = fixture();
  const [session] = f.pendingInteractivePrompts.keys();
  f.pendingInteractivePrompts.clear();
  if (card) f.pendingInteractivePrompts.set(session, { timestamp: 0, isConfirmation: false, ...parseInteractivePrompt(card, true)! });
  f.state.menu = screen;
  const err = await f.deliver(body, "answer").then(() => null, (e: { reason?: string }) => e);
  const keys = f.events.filter((event: string) => event !== "paste");
  if (err) return keys.length || f.bodies.length ? `failed after ${keys.join(" ")}` : err.reason ? "x" : "held";
  // Words go in after an Escape that closes a question, or with the Enter that sends them.
  const words = f.bodies.length > 0 || keys[0] === "Escape" && keys.length > 1;
  return [...(words ? keys.filter((key: string) => /^\d$/.test(key)) : keys), ...(words ? ["text"] : [])].join(" ") || "-";
}

describe("every answer on every screen", () => {
  const [head, ...rows] = TABLE.trim().split("\n").map((line) => line.split("|").map((cell) => cell.trim()));
  test("the table names every answer and every screen", () => {
    expect(head.slice(1)).toEqual(Object.keys(SCREENS));
    expect(rows.map((row) => row[0])).toEqual(Object.keys(ANSWERS));
  });
  for (const [name, ...cells] of rows) {
    test(name, async () => {
      const answer = ANSWERS[name];
      const got: Record<string, string> = {};
      for (const [screen, pane] of Object.entries(SCREENS)) got[screen] = typeof answer === "string" ? await send(answer, pane) : await send(answer.text, pane, SCREENS[answer.on]!);
      expect(got).toEqual(Object.fromEntries(cells.map((cell, i) => [head[i + 1], cell])));
    }, 30_000);
  }
});

test("a card for any line of any screen presses that line, or nothing", async () => {
  const menus = Object.entries(SCREENS).flatMap(([name, pane]) => (pane ? [{ name, pane, menu: parseInteractivePrompt(pane, true)! }] : [])).filter(({ menu }) => !menu.isConfirmation);
  let pressed = 0;
  for (const source of menus) {
    for (const [i, { label }] of source.menu.options.entries()) {
      for (const target of menus) {
        const rows = target.menu.options.flatMap((o, at) => (o.label === label ? [String(target.menu.misnumbered?.[at] ?? at + 1)] : []));
        const got = await send(card([String(i + 1)], label), target.pane);
        expect({ label, on: target.name, got }).toEqual({ label, on: target.name, got: rows.length === 1 && target.name !== "planCut" ? rows[0] : "x" });
        if (got !== "x") pressed++;
      }
    }
  }
  expect(pressed).toBeGreaterThan(30);
}, 60_000);
