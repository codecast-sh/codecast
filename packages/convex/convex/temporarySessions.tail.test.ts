// What a window shows and what the server read for Delete now must come out equal for a real session, or Delete now would never open.
// Every row here is made the way a real session makes it: the agent's own transcript goes through the daemon's parser and wire
// preparation (packages/cli), the server's addMessages stores it, listMessages and listMessagesTail serve it, the web store applies it
// as it applies a live tail, and readForPress (the read the review makes before it asks) is compared with the rows the window holds by
// what they say. Claude, Codex, OpenCode and Gemini shape their messages differently (thinking as a block, a summary, a part or a list
// of thoughts, a tool result beside its call or in a later entry), and a very long result is cut by the wire preparation before it is stored.
import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { api } from "./_generated/api";
import { unseenRows } from "@codecast/shared/contracts/temporaryReview";
import { PRESS_PAGE_ROWS } from "./lib/temporaryTail";
import { useInboxStore } from "../../web/store/inboxStore";
import { parseCodexSessionFile, parseGeminiSessionFile, parseOpencodeSessionFile, parseSessionFile } from "../../cli/src/parser";
import { beginMessagePreparation, finishPreparationMessage } from "../../cli/src/messagePreparation";
import { pressNow, rowOf, setup, temporary, type World } from "./temporarySessions.testkit";

const long = "x".repeat(60_000);
const claude = [
  { type: "user", uuid: "c-u1", timestamp: "2026-12-22T10:00:00.000Z", message: { role: "user", content: "list the files, naïve café 日本語" } },
  { type: "assistant", uuid: "c-a1", timestamp: "2026-12-22T10:00:01.000Z", message: { role: "assistant", model: "claude-opus-5-5", content: [
    { type: "thinking", thinking: "I should run ls." }, { type: "text", text: "Running it." }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
  ] } },
  { type: "user", uuid: "c-u2", timestamp: "2026-12-22T10:00:02.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: long }] } },
  { type: "assistant", uuid: "c-a2", timestamp: "2026-12-22T10:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
].map((e) => JSON.stringify(e)).join("\n");

const codexEntry = (ts: string, payload: unknown, type = "response_item") => JSON.stringify({ timestamp: ts, type, payload });
const codex = [
  codexEntry("2026-12-22T10:00:00Z", { model: "gpt-6-astra" }, "turn_context"),
  codexEntry("2026-12-22T10:00:00Z", { type: "message", role: "user", content: [{ type: "input_text", text: "list the files" }] }),
  codexEntry("2026-12-22T10:00:01Z", { type: "reasoning", summary: [{ text: "Need ls" }] }),
  codexEntry("2026-12-22T10:00:02Z", { type: "function_call", name: "exec", call_id: "call_1", arguments: JSON.stringify({ cmd: ["ls", "-la"] }) }),
  codexEntry("2026-12-22T10:00:03Z", { type: "function_call_output", call_id: "call_1", output: "a\nb\nc" }),
  codexEntry("2026-12-22T10:00:04Z", { type: "message", role: "assistant", content: [{ type: "output_text", text: "Three files." }] }),
].join("\n");

const gemini = JSON.stringify({
  sessionId: "g1", projectHash: "ph", startTime: "2026-12-22T10:00:00Z", lastUpdated: "2026-12-22T10:00:05Z",
  messages: [
    { id: "g-m1", timestamp: "2026-12-22T10:00:00Z", type: "user", content: [{ text: "list the files" }] },
    { id: "g-m2", timestamp: "2026-12-22T10:00:02Z", type: "gemini", content: "Listing.", thoughts: [{ subject: "Plan", description: "run ls", timestamp: "2026-12-22T10:00:01Z" }],
      toolCalls: [{ id: "tc1", name: "run_shell_command", args: { command: "ls" }, status: "success", result: [{ functionResponse: { id: "tc1", name: "run_shell_command", response: { output: "a b c" } } }] }] },
    { id: "g-m3", timestamp: "2026-12-22T10:00:04Z", type: "gemini", content: "Three files." },
  ],
});

const opencode = fs.readFileSync(path.join(__dirname, "../../cli/src/__fixtures__/opencode/session-tools.sanitized.json"), "utf-8");

const sessions: Array<{ agent: string; name: string; make: () => any[] }> = [
  { agent: "claude_code", name: "Claude", make: () => parseSessionFile(claude) },
  { agent: "codex", name: "Codex", make: () => parseCodexSessionFile(codex) },
  { agent: "gemini", name: "Gemini", make: () => parseGeminiSessionFile(gemini) },
  { agent: "opencode", name: "OpenCode", make: () => parseOpencodeSessionFile(opencode) },
];

const wire = (parsed: any[]) => JSON.parse(JSON.stringify(beginMessagePreparation(parsed, "transcript").map(finishPreparationMessage)));
const send = (w: World, action: string, conv: unknown, p: unknown) =>
  w.as(w.me).mutation(api.dispatch.dispatch, { action, args: [String(conv)], result: { press: p } } as any) as Promise<any>;

/** What a window holds after it opened the session: the newest page as listMessages served it, then the live tail from the start,
 *  applied by the store as it applies one. */
async function windowHolds(w: World, conv: any) {
  const id = String(conv);
  // A new window: another test's session of the same id left rows in the store.
  useInboxStore.setState({ messages: {}, pagination: {} } as any);
  const page: any = await w.as(w.me).query(api.conversations.listMessages, { conversation_id: id, paginationOpts: { numItems: 200, cursor: null } });
  useInboxStore.getState().setMessages(id, [...page.page].reverse(), { hasMoreAbove: !page.isDone, initialized: true });
  const served: any = await w.as(w.me).query(api.conversations.listMessagesTail, { conversation_id: id, after_timestamp: 0 });
  useInboxStore.getState().applyTailMessages(id, 0, served.messages, served.last_timestamp);
  return { served: served.messages as any[], held: useInboxStore.getState().messages[id] as any[] };
}
/** The read the review makes, and the press its three values make. */
const readOf = (w: World, conv: unknown) => w.as(w.me).query(api.sessionDelete.readForPress, { conversation_id: String(conv) }) as Promise<any>;
const namedBy = (r: any) => ({ messages: r.message_count, transcript: r.transcript_revision, tail: r.tail_signature });

describe("what a window shows is what the server reads for Delete now", () => {
  for (const { agent, name, make } of sessions) {
    test(`${name}: every row of a real session is on screen with the content the server reads, so the dialog opens and the press applies`, async () => {
      const w = await setup();
      const conv = await temporary(w, 10 * 60_000, { agent_type: agent, message_count: 0 });
      const messages = wire(make());
      expect(messages.length).toBeGreaterThanOrEqual(2);
      await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages } as any);
      const stored = await w.t.run((ctx: any) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", conv)).collect());
      expect(stored.length).toBe(messages.length);
      // At least one row has each of the parts the comparison reads (the shapes differ by agent, so what each has is stated).
      const parts = { thinking: stored.some((m: any) => m.thinking), calls: stored.some((m: any) => m.tool_calls?.length), results: stored.some((m: any) => m.tool_results?.length) };
      expect(parts.calls && parts.results).toBe(true);
      expect(parts.thinking).toBe(true);
      if (agent === "claude_code") expect(stored.some((m: any) => m.tool_results?.some((r: any) => r.content.includes("[truncated")))).toBe(true);
      const { held } = await windowHolds(w, conv);
      expect(held.length).toBe(stored.length);
      const read = await readOf(w, conv);
      expect(read.page.length).toBe(stored.length);
      expect(unseenRows(held, read.page)).toEqual([]);
      expect(read.tail_signature).not.toBeNull();
      // And through the real mutation: the press the dialog would send applies.
      const press = { ...(await pressNow(w, conv)), ...namedBy(read) };
      expect(await send(w, "deleteTemporaryNow", conv, press)).toMatchObject({ status: "expired" });
      expect((await rowOf(w.t, conv))?.phase).toBe("expired");
    });
  }

  // The store holds a session's messages as one run ending at the newest it has heard of. A session opened on a search hit or a message
  // link draws its window from the component's own state and loads no tail into the store, so what the store holds there is nothing,
  // or the run the last visit left. Such a window does not show the newest page.
  test("a window that holds none of the newest page, or a short run of it, has rows the server read that it does not show", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { agent_type: "claude_code", message_count: 0 });
    const t = Date.now();
    const rows = Array.from({ length: PRESS_PAGE_ROWS + 20 }, (_, i) => ({ message_uuid: `r${i}`, role: i % 2 ? "assistant" : "user", content: `row ${i}`, timestamp: t - (PRESS_PAGE_ROWS + 20 - i) * 60_000 }));
    for (let i = 0; i < rows.length; i += 20) await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: rows.slice(i, i + 20) } as any);
    const { held } = await windowHolds(w, conv);
    const read = await readOf(w, conv);
    expect(read.page.length).toBe(PRESS_PAGE_ROWS);
    expect(read.has_more_above).toBe(true);
    expect(unseenRows(held, read.page)).toEqual([]);
    expect(unseenRows([], read.page).length).toBe(PRESS_PAGE_ROWS);
    expect(unseenRows(held.slice(-3), read.page).length).toBe(PRESS_PAGE_ROWS - 3);
    // Spaced a minute apart, the rows inside the margin are few, so the press applies.
    expect(await send(w, "deleteTemporaryNow", conv, { ...(await pressNow(w, conv)), ...namedBy(read) })).toMatchObject({ status: "expired" });
  });

  test("a message since the read: the press that names the older read is refused", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { agent_type: "claude_code", message_count: 0 });
    const t = Date.now();
    await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: "a", role: "user", content: "hi", timestamp: t - 5000 }, { message_uuid: "b", role: "assistant", content: "hello", timestamp: t - 4000 }] } as any);
    const read = await readOf(w, conv);
    await w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages: [{ message_uuid: "c", role: "assistant", content: "one more", timestamp: t }] } as any);
    expect(await send(w, "deleteTemporaryNow", conv, { ...(await pressNow(w, conv)), ...namedBy(read) })).toMatchObject({ status: "revived" });
  });
});
