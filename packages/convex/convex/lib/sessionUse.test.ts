import { expect, test } from "bun:test";
import { sessionUseOf } from "./sessionUse";

const NOW = 1_800_000_000_000;
const H = 60 * 60 * 1000;
const D = 24 * H;

test("measured use covers the days it can: a session younger than the week, and a session read at the cap", () => {
  // Three days old: the figure is over three days, not seven.
  expect(sessionUseOf([{ timestamp: NOW - 2 * D, usage: { input_tokens: 300, output_tokens: 0 } }], NOW - 3 * D, NOW)).toMatchObject({ days: 3, tokens: 300, per_day: { tokens: 100 } });
  // At the cap, the newest rows span two days: the figure covers those two, and says it was cut.
  const rows = Array.from({ length: 4 }, (_, i) => ({ timestamp: NOW - i * 12 * H, usage: { input_tokens: 50, output_tokens: 0 } }));
  expect(sessionUseOf(rows, NOW - 30 * D, NOW, 4)).toMatchObject({ days: 2, tokens: 200, per_day: { tokens: 100 }, truncated: true, messages_read: 4 });
});
