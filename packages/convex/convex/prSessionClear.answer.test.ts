import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { api } from "./_generated/api";
import { BARE, NOW, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

// Only a person's answer to the agent's own question holds a session after its pull request ended. What a
// machine writes on the same tool call (the SDK backend's deny for a message that is no answer, a scraped
// terminal dialog whose own deadline lapsed) is no answer, and holds nothing.

const MERGE = NOW - 10 * 60_000;
type World = Awaited<ReturnType<typeof world>>;

async function working(w: World) {
  const s = await w.session(w.ids.ana, { ...BARE });
  await w.daemon(s, "working");
  await w.link(s);
  await w.end("merged", MERGE);
  await w.clear();
  return s;
}
const settle = async (w: World, s: any) => {
  await w.sync(s, { role: "assistant", content: "Done.", timestamp: NOW - 60_000 });
  await w.settle(s);
  await w.verdict(s, "done");
  await w.drain();
};
const resultOf = (id: string, content: string, is_error?: boolean) => ({ role: "user", timestamp: NOW - 5 * 60_000, tool_results: [{ tool_use_id: id, content, ...(is_error === undefined ? {} : { is_error }) }] });
const stamp = async (w: World, s: any) => (await w.row(s)).last_person_turn_at;

describe("a result the SDK backend writes when a message is no answer", () => {
  test("the deny it writes for a delivered message (an error result) holds nothing, and the session closes", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE + 30_000);
    // The merge's own wake arrives while the question is open, and the backend denies the question for it.
    await w.wake(s, MERGE + 40_000);
    await w.sync(s, resultOf("toolu_q1", "The user replied in chat instead of answering; their message follows.", true));
    expect(await stamp(w, s)).toBeUndefined();
    await settle(w, s);
    expect(await w.hidden(s)).toBe(true);
  });

  test("the same deny without the error flag is still no answer: its words are known", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE + 30_000);
    await w.sync(s, resultOf("toolu_q1", "The user replied in chat instead of answering; their message follows."));
    await w.sync(s, { ...resultOf("toolu_q1", "The user dismissed the question without picking an option."), timestamp: NOW - 4 * 60_000 });
    expect(await stamp(w, s)).toBeUndefined();
  });

  test("a person's own words typed into the question are theirs: they hold it", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE + 30_000);
    await w.sync(s, resultOf("toolu_q1", "The user answered in their own words instead of picking an option: not yet, wait for QA", true));
    expect(await stamp(w, s)).toBe(NOW - 5 * 60_000);
  });

  test("a rejection the terminal records (an error result) holds nothing", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE + 30_000);
    await w.sync(s, resultOf("toolu_q1", "The user doesn't want to proceed with this tool use.", true));
    expect(await stamp(w, s)).toBeUndefined();
  });
});

describe("a scraped terminal dialog the daemon closes itself", () => {
  const synthetic = "interactive-prompt-s1-abc123";
  const cases: [string, string, boolean][] = [
    ["an unattended agent's dialog that timed out", "Timed out in the terminal", false],
    // Esc or a local keypress at the terminal the kill would stop: the person is there, so it holds (keep when in doubt).
    ["a dialog closed in the terminal (Esc or a keypress)", "Closed in the terminal", true],
    ["a person's answer from the app", "Answered from the app: Yes, proceed", true],
    ["a resolution no rule names", "Resolved some other way", true],
    ["a person's answer from the app without a label", "Answered from the app", true],
  ];
  for (const [what, content, holds] of cases) {
    test(`${what} ${holds ? "holds the session" : "holds nothing"}`, async () => {
      const w = await world();
      const s = await working(w);
      await w.ask(s, MERGE + 30_000, synthetic);
      await w.sync(s, resultOf(synthetic, content));
      expect(await stamp(w, s)).toBe(holds ? NOW - 5 * 60_000 : undefined);
    });
  }
});

describe("finding the question an answer belongs to", () => {
  test("a parallel call batch: another call's result lands first, then the answer", async () => {
    const w = await world();
    const s = await working(w);
    await w.sync(s, { role: "assistant", content: "", timestamp: MERGE + 30_000, tool_calls: [{ id: "toolu_b9", name: "Bash", input: "{}" }, { id: "toolu_q9", name: "AskUserQuestion", input: "{}" }] });
    await w.sync(s, { role: "user", timestamp: MERGE + 31_000, tool_results: [{ tool_use_id: "toolu_b9", content: "ok" }] });
    await w.sync(s, resultOf("toolu_q9", 'User has answered your questions: "Ship?"="Yes"'));
    expect(await stamp(w, s)).toBe(NOW - 5 * 60_000);
  });

  test("a scraped card stamped later than the real question does not hide it", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE + 30_000, "toolu_real");
    await w.ask(s, MERGE + 90_000, "interactive-prompt-s1-def456");
    await w.sync(s, resultOf("toolu_real", 'User has answered your questions: "Ship?"="Yes"'));
    expect(await stamp(w, s)).toBe(NOW - 5 * 60_000);
  });

  test("a question already answered stays answered: a second result for it stamps nothing new", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE + 30_000);
    await w.sync(s, { ...resultOf("toolu_q1", 'User has answered your questions: "Ship?"="Yes"'), timestamp: MERGE + 40_000 });
    for (let i = 0; i < 6; i++) await w.sync(s, { role: "assistant", content: `step ${i}`, timestamp: MERGE + 50_000 + i });
    await w.sync(s, resultOf("toolu_q1", "late echo"));
    expect(await stamp(w, s)).toBe(MERGE + 40_000);
  });
});

describe("the daemon's batch path", () => {
  const batch = (w: World, s: any, messages: unknown[]) => w.t.withIdentity({ subject: `${w.ids.ana}|session` }).mutation(api.messages.addMessages, { conversation_id: s, messages } as any);

  test("the wake, then a typed message, synced as one batch: the stamp moves only for the typed one, and the session stays", async () => {
    const w = await world();
    const s = await working(w);
    const wakeText = (await import("@codecast/shared/contracts")).formatScheduledTask({ title: "pr wake", trigger: "tr-1", event: "pr_merged", body: "acme/app#12 merged, which this session waited on." });
    await batch(w, s, [{ role: "user", content: wakeText, timestamp: MERGE + 30_000 }]);
    expect(await stamp(w, s)).toBeUndefined();
    await batch(w, s, [{ role: "assistant", content: "On it.", timestamp: MERGE + 60_000 }, { role: "user", content: "also rename the helper", timestamp: NOW - 5 * 60_000 }]);
    expect(await stamp(w, s)).toBe(NOW - 5 * 60_000);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
  });

  test("the wake alone, synced as a batch, holds nothing and the session closes", async () => {
    const w = await world();
    const s = await working(w);
    const wakeText = (await import("@codecast/shared/contracts")).formatScheduledTask({ title: "pr wake", trigger: "tr-1", event: "pr_merged", body: "acme/app#12 merged, which this session waited on." });
    await batch(w, s, [{ role: "user", content: wakeText, timestamp: MERGE + 30_000 }]);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(true);
  });

  test("a deny in a batch holds nothing and a real answer in a batch does", async () => {
    const w = await world();
    const s = await working(w);
    await batch(w, s, [
      { role: "assistant", content: "", timestamp: MERGE + 30_000, tool_calls: [{ id: "toolu_a", name: "AskUserQuestion", input: "{}" }] },
      { role: "user", timestamp: MERGE + 40_000, tool_results: [{ tool_use_id: "toolu_a", content: "The user replied in chat instead of answering; their message follows.", is_error: true }] },
    ]);
    expect(await stamp(w, s)).toBeUndefined();
    await batch(w, s, [
      { role: "assistant", content: "", timestamp: MERGE + 50_000, tool_calls: [{ id: "toolu_b", name: "AskUserQuestion", input: "{}" }] },
      { role: "user", timestamp: NOW - 5 * 60_000, tool_results: [{ tool_use_id: "toolu_b", content: "User has answered your questions" }] },
    ]);
    expect(await stamp(w, s)).toBe(NOW - 5 * 60_000);
  });
});

describe("the words the filter matches are the ones the CLI writes", () => {
  const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
  test("the SDK backend's denies and the daemon's terminal closes still say what the filter expects", () => {
    const backend = read("../../cli/src/claudeSdk/backend.ts");
    for (const t of ["The user replied in chat instead of answering", "The user answered in their own words instead of picking an option:", "The user dismissed the question"]) expect(backend).toContain(t);
    const daemon = read("../../cli/src/daemon.ts");
    for (const t of ["Timed out in the terminal", "Closed in the terminal", "Answered from the app"]) expect(daemon).toContain(t);
  });
});
