import { afterEach, expect, test } from "bun:test";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

// The rebuild's own resume does not reset the count, but a message a resume
// carries into a pane that died by itself proves the session works again.
test("a message resumed into a session whose pane died lets a later streak rebuild again", async () => {
  const f = fixture();
  f.pendingInteractivePrompts.clear();
  const unreadable = "  a screen with no composer, no rule and no dialog footer\n  that no rule in the classifier knows";
  f.state.menu = unreadable;
  const resumed: unknown[] = [];
  f.hooks.resume = (...args: unknown[]) => resumed.push(args[1]) > 0;
  const attempt = async (n: number) => {
    await f.scan([{ _id: `m${n}`, content: `please continue ${n}` }]);
    for (const timer of f.timers.splice(0)) if (timer.ms === 5000 && !timer.cancelled) await timer.fn();
    f.clock.now += 20_000;
  };
  for (let n = 1; n <= 15; n++) await attempt(n);
  expect(f.killed).toHaveLength(3);

  f.hooks.live = () => ({ tmuxTarget: null });
  await attempt(16);
  expect(resumed.at(-1)).toBe("please continue 16");
  f.hooks.live = undefined;
  for (let n = 17; n <= 21; n++) await attempt(n);
  expect(f.killed).toHaveLength(4);
}, 30_000); // 21 deliveries: 3 to 7 s alone on a busy machine
