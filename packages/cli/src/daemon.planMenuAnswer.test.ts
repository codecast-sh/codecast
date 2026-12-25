import { afterEach, describe, expect, test } from "bun:test";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";
import { NOT_PLAN_MENUS, PLAN_MENUS, planPane } from "./test-helpers/planMenuFixtures";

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

describe("the plan card's answer lands on the line that says it", () => {
  for (const menu of PLAN_MENUS) {
    for (const intent of ["clear", "keep", "changes"] as const) {
      const key = menu[intent];
      test(`${menu.version} ${menu.name}: ${intent} ${key === null ? "presses nothing" : `presses ${key}`}`, async () => {
        const events = await answer(planPane(menu.rows), SENT[intent]);
        // Request changes types its words after the key and submits them.
        expect(events).toEqual(key === null ? [] : intent === "changes" ? [String(key), "Enter"] : [String(key)]);
      }, 30_000); // loads the delivery path: 5 s is not enough on a busy machine
    }
  }
});

describe("a plan answer reaches no other dialog", () => {
  for (const { name, screen } of NOT_PLAN_MENUS) {
    for (const intent of ["clear", "keep", "changes"] as const) {
      test(`${intent} on ${name} presses nothing`, async () => {
        expect(await answer(screen, SENT[intent])).toEqual([]);
      }, 30_000);
    }
  }
});

test("a question menu's own option still lands by its number", async () => {
  const screen = "Which one?\n❯ 1. Alpha\n  2. Bravo\n  3. Type something.\n  4. Chat about this\nEnter to select · ↑/↓ to navigate · Esc to cancel";
  expect(await answer(screen, { __cc_poll: true, keys: ["2"], display: "Bravo" })).toEqual(["2"]);
}, 30_000);
