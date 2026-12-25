import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

const pane = (name: string) => readFileSync(new URL(`./__fixtures__/claude-panes/${name}`, import.meta.url), "utf8");
const account = pane("resume-other-account.txt");
const copy = pane("resume-other-account-copy.txt");

async function answer(screen: string, key: string, display?: string) {
  const f = fixture();
  const lines = screen.split("\n");
  let cursor = lines.findIndex(line => line.startsWith("  ❯ "));
  const confirmed: string[] = [];
  f.state.menu = screen;
  f.hooks.input = (event: string) => {
    if (event === "Enter") confirmed.push(lines[cursor].slice(4));
    if (event === "Up" || event === "Down") {
      lines[cursor] = lines[cursor].replace("❯", " ");
      cursor += event === "Up" ? -1 : 1;
      lines[cursor] = lines[cursor].replace(/^    /, "  ❯ ");
      f.state.menu = lines.join("\n");
    }
  };
  await expect(f.deliver(JSON.stringify({ __cc_poll: true, keys: [key], display }), "answer")).resolves.toBe(true);
  return { keys: f.events, confirmed };
}

test("a late Exit Claude Code answer presses nothing on the copy dialog", async () => {
  expect(await answer(copy, "1", "Exit Claude Code")).toEqual({ keys: [], confirmed: [] });
}, 30_000); // loads the delivery path: 5 s is not enough on a busy machine

test("a late Continue answer presses nothing on the account dialog", async () => {
  expect(await answer(account, "1", "Continue")).toEqual({ keys: [], confirmed: [] });
});

test("the label selects Continue even when the digit points to Go Back", async () => {
  expect(await answer(copy, "2", "Continue")).toEqual({ keys: ["Up", "Enter"], confirmed: ["Continue"] });
});

test("an answer without a display still selects by digit", async () => {
  expect(await answer(copy, "1")).toEqual({ keys: ["Up", "Enter"], confirmed: ["Continue"] });
});

test("a card can omit the recommended suffix from the row label", async () => {
  const screen = copy.replace("    Continue\n", "    Continue (Recommended)\n");
  expect(await answer(screen, "2", "Continue")).toEqual({ keys: ["Up", "Enter"], confirmed: ["Continue (Recommended)"] });
});

test("duplicate labels after removing the recommended suffix press nothing", async () => {
  const screen = copy.replace("❯ Go Back", "❯ Continue (Recommended)");
  expect(await answer(screen, "1", "Continue")).toEqual({ keys: [], confirmed: [] });
});

test.each(["", "continue", "Cont"])("the inexact display %j presses nothing", async display => {
  expect(await answer(copy, "1", display)).toEqual({ keys: [], confirmed: [] });
});

// A transcript line echoing the label carries the same glyph as the dialog's cursor.
const echoed = copy.replace("● hello\n", "● hello\n\n❯ Continue\n");

test("an echo of the label above the dialog does not move the highlight off the dialog", async () => {
  expect(await answer(echoed, "1", "Continue")).toEqual({ keys: ["Up", "Enter"], confirmed: ["Continue"] });
});

test("an echo of the label above a dialog still redrawing presses nothing", async () => {
  const f = fixture();
  f.state.menu = echoed;
  const redrawing = echoed.replace("    Continue\n  ❯ Go Back\n", "\n\n");
  f.hooks.exec = async (args: string[]) => {
    if (args[0] === "capture-pane" && args.includes("-30")) f.state.menu = redrawing;
  };
  await f.deliver(JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Continue" }), "answer").catch(() => false);
  expect(f.events).not.toContain("Enter");
});
