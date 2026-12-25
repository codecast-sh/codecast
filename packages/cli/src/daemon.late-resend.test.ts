import { afterEach, describe, expect, test } from "bun:test";
import { SdkQuestionOpenError } from "./claudeSdk/backend";
import { releasePromptHold } from "./pendingPromptHold";
import { cleanupFixtures, confirmation, fixture } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

// "Send again" on a refused answer sends the person's words as an ordinary message, named `late-answer_<time>`.
// They are no answer to whatever is open when they land: "Blue buttons should go in step 2" must not pick
// Blue, and "Yes to steps 1 and 3, but split step 2 in two" must not press Yes on a permission. The message
// waits until the prompt closes and then goes in as text.

const questionMenu = [
  "Which colour should the buttons be?",
  "",
  "❯ 1. Red",
  "  2. Blue",
  "  3. Type something else",
  "",
  "Enter to select · ↑/↓ to navigate · Esc to cancel",
].join("\n");

const row = (id: string, content: string, resend: boolean) => ({ _id: id, content, human: true, created_at: 1_000_000, client_id: resend ? "late-answer_1700000000000" : `optimistic_1700000000000_${id}` });
const keysOf = (events: string[]) => events.filter((e) => e !== "paste");

describe("a Send again never becomes a key", () => {
  // The same words are sent as a person's typed message first, to show the converter would have pressed a key.
  const cases: Array<{ name: string; words: string; setup: (f: ReturnType<typeof fixture>) => void; pressed: string[] }> = [
    {
      name: "a card the daemon scraped (a question)",
      words: "Deploy it after step 2 of the plan",
      setup: () => {},
      pressed: ["1"],
    },
    {
      name: "a permission card read off the screen",
      words: "Continue with steps 1 and 3, but split step 2 in two",
      setup: (f) => { f.prompt.isConfirmation = true; f.prompt.options = [{ label: "Continue" }, { label: "Cancel" }]; f.state.menu = confirmation; },
      pressed: ["Enter"],
    },
    {
      name: "a permission card whose option is Yes",
      words: "Yes to steps 1 and 3, but split step 2 in two",
      setup: (f) => { f.prompt.options = [{ label: "Yes" }, { label: "No" }]; f.state.menu = "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to select · Esc to cancel"; },
      pressed: ["1"],
    },
    {
      name: "a plan card",
      words: "Yes, and auto-accept edits, but split step 2 in two",
      setup: (f) => { f.prompt.options = [{ label: "Yes, and auto-accept edits" }, { label: "No, keep planning" }]; f.state.menu = "Would you like to proceed?\n❯ 1. Yes, and auto-accept edits\n  2. No, keep planning\nEnter to select · Esc to cancel"; },
      pressed: ["1"],
    },
    {
      name: "the question menu on the screen, naming an option",
      words: "Blue buttons should go in step 2 of the plan",
      setup: (f) => { f.pendingInteractivePrompts.clear(); f.state.menu = questionMenu; },
      pressed: ["2"],
    },
  ];

  for (const c of cases) {
    test(`${c.name}: typed it presses a key, sent again it waits and then goes in as text`, async () => {
      const typed = fixture();
      c.setup(typed);
      await typed.scan([row("typed", c.words, false)]);
      expect(keysOf(typed.events)).toEqual(c.pressed);

      const again = fixture();
      c.setup(again);
      await again.scan([row("again", c.words, true)]);
      expect(again.events).toEqual(["hold:again"]);
      expect(again.state.menu).not.toBeNull();
      expect(again.bodies).toEqual([]);
      // The prompt closes, and the words are delivered as the message they are.
      again.state.menu = null;
      releasePromptHold("conv");
      await again.scan([row("again", c.words, true)]);
      expect(again.bodies).toEqual([c.words]);
      expect(again.events).not.toContain("Escape");
    }, 30_000);
  }

  test("words that name no option are not typed past the question menu either", async () => {
    const words = "Make everything taller and add a footer";
    const typed = fixture();
    typed.pendingInteractivePrompts.clear();
    typed.state.menu = questionMenu;
    await typed.scan([row("typed", words, false)]);
    expect(typed.events).toContain("Escape");

    const again = fixture();
    again.pendingInteractivePrompts.clear();
    again.state.menu = questionMenu;
    await again.scan([row("again", words, true)]);
    expect(again.events).toEqual(["hold:again"]);
  }, 30_000);

  test("a card's own click is still a key", async () => {
    const f = fixture();
    await f.scan([row("click", JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Deploy" }), false)]);
    expect(keysOf(f.events)).toEqual(["1"]);
  }, 30_000);
});

describe("on the SDK backend", () => {
  function sdkSession() {
    const delivered: Array<{ id: string; machine?: boolean; lateResend?: boolean; forced?: boolean }> = [];
    const backend = {
      owns: () => true, specFor: () => ({}), sessionFor: () => undefined, isRunning: () => true,
      deliver: async (_conv: string, id: string, _text: string, _uuid: string, from: { machine?: boolean; lateResend?: boolean; forced?: boolean }) => {
        if (from.lateResend && !from.forced) throw new SdkQuestionOpenError();
        return delivered.push({ id, ...from }) && "sent";
      },
    };
    return { backend, delivered };
  }

  test("the daemon tells the host a message is a Send again, so a question that is open is not answered with it", async () => {
    const sdk = sdkSession();
    const f = fixture("tmux", true, sdk.backend);
    await f.scan([row("again", "Blue buttons should go in step 2 of the plan", true)]);
    expect(f.events).toEqual(["hold:again"]);
    expect(sdk.delivered).toEqual([]);
    await f.scan([row("typed", "Blue buttons should go in step 2 of the plan", false)]);
    expect(sdk.delivered).toEqual([{ id: "typed", machine: false, lateResend: false, forced: false }]);
  }, 30_000);
});
