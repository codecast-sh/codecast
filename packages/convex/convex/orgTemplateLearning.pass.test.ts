import { afterAll, afterEach, expect, mock, test } from "bun:test";
import * as anthropic from "./lib/anthropic";

// A copy taken before the mock: the namespace is live, so once mocked it reads the mock, and restoring it would leave
// callModelMetered stubbed for every file after this one in the process (GitHub runs convex's tests as one).
const real = { ...anthropic };

// The pass action calls the model once per due instance. A failed call's reason, in the API's
// own words, must reach the publisher's answer: the CLI prints it in place of a guess.
const calls: Array<{ reply: { text: string } | null; error?: string }> = [];
mock.module("./lib/anthropic", () => ({ ...real, callModelMetered: async () => calls.shift() ?? { reply: null } }));
// bun applies mock.module to the whole test process, so put the real module back for the files that run after this one.
afterAll(() => { mock.module("./lib/anthropic", () => real); });
const { learnPass } = await import("./orgTemplateLearning");

const key = process.env.ANTHROPIC_API_KEY;
afterEach(() => { calls.length = 0; if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key; });

/** An action context whose first query is the pass plan and each later one an instance's digest. */
function ctxFor(instances: number) {
  let queries = 0;
  return {
    runQuery: async () => (queries++ === 0
      ? { user_id: "user-1", instances: Array.from({ length: instances }, (_, i) => `inst-${i}`), remaining: 0 }
      : { request: { system: "s", prompt: "p" }, signal_keys: ["k"], workspace: "team:t" }),
    runMutation: async (_ref: unknown, args: { reply: string | null }) => ({ read: true, failed: args.reply === null, filed: [], refused: {} }),
  };
}

test("a failed model call's reason reaches the answer once, beside the failed count", async () => {
  const spent = "Your credit balance is too low to access the Anthropic API.";
  calls.push({ reply: null, error: spent }, { reply: null, error: spent }, { reply: { text: "[]" } });
  const out = await (learnPass as any)._handler(ctxFor(3), { template_id: "growth" });
  expect(out).toMatchObject({ read: 3, failed: 2, remaining: 2, errors: [spent] });
});

test("a call that fails without a reason says whether the key is missing", async () => {
  delete process.env.ANTHROPIC_API_KEY;
  expect((await (learnPass as any)._handler(ctxFor(1), { template_id: "growth" })).errors).toEqual(["ANTHROPIC_API_KEY is not set on this deployment"]);
  process.env.ANTHROPIC_API_KEY = "set";
  expect((await (learnPass as any)._handler(ctxFor(1), { template_id: "growth" })).errors).toEqual(["the model gave no usable reply"]);
});

test("a clean pass carries no errors", async () => {
  calls.push({ reply: { text: "[]" } });
  expect((await (learnPass as any)._handler(ctxFor(1), { template_id: "growth" })).errors).toEqual([]);
});
