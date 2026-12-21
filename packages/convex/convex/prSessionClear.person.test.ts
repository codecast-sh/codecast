import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { BARE, NOW, world } from "./prSessionClear.testkit";

setDefaultTimeout(60_000);

// What a person's word to the session after the pull request ended does, driven through the real
// message sync: the merge's own wake is machine-delivered and holds nothing, a typed message does,
// and so does an answer to the agent's own question (a tool result, which no typed-turn rule counts).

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
/** The agent answers whatever came last, its turn ends, and the settle check reads it as done. */
const settle = async (w: World, s: any) => {
  await w.sync(s, { role: "assistant", content: "Done.", timestamp: NOW - 60_000 });
  await w.settle(s);
  await w.verdict(s, "done");
  await w.drain();
};

describe("what holds a session open after its pull request ended", () => {
  test("the merge's own wake, delivered as a scheduler row, holds nothing: the session closes", async () => {
    const w = await world();
    const s = await working(w);
    await w.wake(s, MERGE + 30_000);
    expect((await w.row(s)).last_person_turn_at).toBeUndefined();
    await settle(w, s);
    expect(await w.hidden(s)).toBe(true);
  });

  test("a message the person types after the wake holds it, and the stamp moves only then", async () => {
    const w = await world();
    const s = await working(w);
    await w.wake(s, MERGE + 30_000);
    expect((await w.row(s)).last_person_turn_at).toBeUndefined();
    const typed = NOW - 5 * 60_000;
    await w.sync(s, { role: "user", content: "also rename the helper", timestamp: typed });
    expect((await w.row(s)).last_person_turn_at).toBe(typed);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
    expect(await w.kills()).toEqual([]);
    expect(await w.stamps()).toEqual([expect.any(Number)]);
  });

  test("answering the agent's own question holds it: the answer is a tool result", async () => {
    const w = await world();
    const s = await working(w);
    await w.wake(s, MERGE + 30_000);
    await w.ask(s, MERGE + 60_000);
    const answered = NOW - 5 * 60_000;
    await w.sync(s, { role: "user", timestamp: answered, tool_results: [{ tool_use_id: "toolu_q1", content: 'User has answered your questions: "Rename it?"="Yes"' }] });
    expect((await w.row(s)).last_person_turn_at).toBe(answered);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
  });

  test("a tool result for any other call is the machine's: it holds nothing", async () => {
    const w = await world();
    const s = await working(w);
    await w.sync(s, { role: "assistant", content: "", timestamp: MERGE + 60_000, tool_calls: [{ id: "toolu_b1", name: "Bash", input: "{}" }] });
    await w.sync(s, { role: "user", timestamp: MERGE + 61_000, tool_results: [{ tool_use_id: "toolu_b1", content: "ok" }] });
    expect((await w.row(s)).last_person_turn_at).toBeUndefined();
    await settle(w, s);
    expect(await w.hidden(s)).toBe(true);
  });

  test("an answer synced in the same batch as the question holds it too", async () => {
    const w = await world();
    const s = await working(w);
    const answered = NOW - 5 * 60_000;
    await w.t.withIdentity({ subject: `${w.ids.ana}|session` }).mutation((await import("./_generated/api")).api.messages.addMessages, {
      conversation_id: s,
      messages: [
        { role: "assistant", content: "", timestamp: MERGE + 60_000, tool_calls: [{ id: "toolu_q2", name: "AskUserQuestion", input: "{}" }] },
        { role: "user", timestamp: answered, tool_results: [{ tool_use_id: "toolu_q2", content: "User has answered your questions" }] },
      ],
    } as any);
    expect((await w.row(s)).last_person_turn_at).toBe(answered);
  });

  test("an answer from before the end synced late stamps its own old time, which holds nothing", async () => {
    const w = await world();
    const s = await working(w);
    await w.ask(s, MERGE - 120_000, "toolu_old");
    await w.sync(s, { role: "assistant", content: "carrying on", timestamp: MERGE - 60_000 });
    await w.sync(s, { role: "user", timestamp: MERGE - 50_000, tool_results: [{ tool_use_id: "toolu_old", content: "answered" }] });
    expect((await w.row(s)).last_person_turn_at ?? 0).toBeLessThan(MERGE);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(true);
  });
});

// A command the person invokes (a skill, a prompt command) reaches the transcript as Claude Code's tagged record of
// it, which the turn model reads as turnless, and its expansion (the skill's body) as the machine's. Neither stamps
// as a typed message, so the person's own invocation is read from the command line itself.
describe("a command the person invokes after the end", () => {
  const TYPED = NOW - 5 * 60_000;
  const line = (name: string, args = "the staging fix") => `<command-message>${name.replace(/^\//, "")}</command-message>\n<command-name>${name}</command-name>\n<command-args>${args}</command-args>`;
  const body = "Base directory for this skill: /skills/cast-verify\n\n# Verify\nCheck the staging fix.";
  const batch = (w: World, s: any, messages: unknown[]) => w.t.withIdentity({ subject: `${w.ids.ana}|session` }).mutation(api.messages.addMessages, { conversation_id: s, messages } as any);

  test("a skill the person invokes holds it, one message at a time: the stamp is the command line's own time", async () => {
    const w = await world();
    const s = await working(w);
    await w.wake(s, MERGE + 30_000);
    await w.sync(s, { role: "user", content: line("/cast-verify"), timestamp: TYPED });
    await w.sync(s, { role: "user", content: body, timestamp: TYPED + 50 });
    expect((await w.row(s)).last_person_turn_at).toBe(TYPED);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
    expect(await w.kills()).toEqual([]);
  });

  test("and as the daemon's batch", async () => {
    const w = await world();
    const s = await working(w);
    await batch(w, s, [{ role: "user", content: line("/cast-verify"), timestamp: TYPED }, { role: "user", content: body, timestamp: TYPED + 50 }]);
    expect((await w.row(s)).last_person_turn_at).toBe(TYPED);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
  });

  test("the command line may come without its message tag, and plugin commands carry a colon", async () => {
    const w = await world();
    const s = await working(w);
    await w.sync(s, { role: "user", content: `<command-name>/shipshape:write-pr</command-name>\n<command-args></command-args>`, timestamp: TYPED });
    expect((await w.row(s)).last_person_turn_at).toBe(TYPED);
  });

  test("a command that runs no turn holds it too when the person types it (compact, model)", async () => {
    const w = await world();
    const s = await working(w);
    await w.sync(s, { role: "user", content: line("/compact", ""), timestamp: TYPED });
    await w.sync(s, { role: "user", content: line("/model", "opus"), timestamp: TYPED + 10 });
    expect((await w.row(s)).last_person_turn_at).toBe(TYPED + 10);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
  });

  test("a ! bash line the person types at the terminal holds it too, and its output row stamps nothing", async () => {
    const w = await world();
    const s = await working(w);
    await w.sync(s, { role: "user", content: "<bash-input>git log --oneline < /dev/null</bash-input>", timestamp: TYPED });
    await w.sync(s, { role: "user", content: "<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>", timestamp: TYPED + 10 });
    expect((await w.row(s)).last_person_turn_at).toBe(TYPED);
    await settle(w, s);
    expect(await w.hidden(s)).toBe(false);
  });

  const nothing: [string, (w: World, s: any) => Promise<unknown>, boolean | null][] = [
    ["a command a loop or the scheduler fires (a fire row just before it)", async (w, s) => {
      await w.sync(s, { role: "system", content: "", subtype: "scheduled_task_fire", timestamp: TYPED - 100 });
      await w.sync(s, { role: "user", content: line("/loop", "5m check the deploy"), timestamp: TYPED });
      // A loop is a wake the session waits on, so it is not done: the stamp is all this case reads.
    }, null],
    ["a command a program queued into the session (a scheduler row echoed back)", async (w, s) => {
      const { insertEnqueuedPendingMessage } = await import("./pendingMessageWrites");
      await w.t.run(async (ctx) => { await insertEnqueuedPendingMessage(ctx as any, { conversationId: s, fromUserId: w.ids.ana, ownerUserId: w.ids.ana, content: "/cast-verify the staging fix", origin: "scheduler", createdAt: TYPED - 100 }); });
      await w.sync(s, { role: "user", content: line("/cast-verify"), timestamp: TYPED });
    }, true],
    ["a command inside a scheduled-task frame", async (w, s) => {
      const { formatScheduledTask } = await import("@codecast/shared/contracts");
      await w.sync(s, { role: "user", content: formatScheduledTask({ title: "nightly", trigger: "tr-2", body: line("/cast-verify") }), timestamp: TYPED });
    }, true],
    ["a bash line's output alone", async (w, s) => {
      await w.sync(s, { role: "user", content: "<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>", timestamp: TYPED });
    }, true],
    ["an empty bash line", async (w, s) => {
      await w.sync(s, { role: "user", content: "<bash-input> </bash-input>", timestamp: TYPED });
    }, true],
    ["a command's own output", async (w, s) => {
      await w.sync(s, { role: "user", content: "<local-command-stdout>Compacted</local-command-stdout>", timestamp: TYPED });
    }, true],
  ];
  for (const [what, act, closes] of nothing) {
    test(`${what} holds nothing`, async () => {
      const w = await world();
      const s = await working(w);
      await act(w, s);
      expect((await w.row(s)).last_person_turn_at).toBeUndefined();
      if (closes === null) return;
      await settle(w, s);
      expect(await w.hidden(s)).toBe(closes);
    });
  }
});
