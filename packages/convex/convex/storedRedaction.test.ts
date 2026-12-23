// `vault scrub`: Vault values taken out of messages codecast already stored,
// driven by its script through the routes it calls.
import { expect, test } from "bun:test";
import { ANA_TOKEN, BEN_TOKEN, STRIPE, api, seed, useVaultTestEnv } from "./secrets.testkit";
import { finderFor, markSession, mergeSpans, passageFinder, scanSession, summarize, type Post } from "../scripts/vault-scrub";

useVaultTestEnv();

// Past 16 characters with no space, so the daemon's rules know this line by itself.
const LETTER = "acct-90417-holder-of-record";
const MARK = "[redacted:known:stripe-live]";

async function world() {
  const s = await seed();
  const { t, as, ana, conv } = s;
  await as(ana).action(api.secrets.create, { name: "stripe-live", kind: "key", payload: { value: STRIPE }, personal: true });
  await as(ana).action(api.secrets.create, { name: "letter", kind: "file", payload: { filename: "l.md", content: `${LETTER}\n${"-".repeat(64)}\n` }, personal: true });
  const ids = await t.run(async (ctx: any) => {
    const say = (timestamp: number, row: any) => ctx.db.insert("messages", { conversation_id: conv, timestamp, ...row });
    const first = await say(1, { role: "user", content: `early ${STRIPE}`, nav_prompt: true });
    await say(2, { role: "assistant", content: " " });
    const second = await say(3, {
      role: "assistant", content: `é😀 key ${STRIPE}, twice ${STRIPE}. ${"-".repeat(64)}`, thinking: `think ${STRIPE}`, model: "m",
      tool_calls: [{ id: STRIPE, name: "Bash", input: JSON.stringify({ command: `echo ${STRIPE}` }) }],
      tool_results: [{ tool_use_id: "a", content: "fine" }, { tool_use_id: "b", content: `got ${LETTER}`, is_error: true }],
    });
    await ctx.db.insert("message_search_recent", { message_id: second, conversation_id: conv, role: "assistant", content: `key ${STRIPE}`, timestamp: 3, source_created_at: 3 });
    await ctx.db.insert("file_change_bodies", { conversation_id: conv, change_key: "k", new_content: `a ${STRIPE}` });
    for (const status of ["delivered", "pending"]) await ctx.db.insert("pending_messages", { conversation_id: conv, from_user_id: ana, content: STRIPE, status, created_at: 1, retry_count: 0 });
    await ctx.db.patch(conv, { last_message_preview: `key ${STRIPE}`, transcript_revision: 7 });
    return { first, second };
  });
  const postAs = (token: string): Post => async (route, body) => (await t.fetch(route, { method: "POST", body: JSON.stringify({ api_token: token, ...body }) })).json();
  const post = postAs(ANA_TOKEN);
  const find = finderFor((await post("/cli/vault/redaction-values", {})).values);
  const row = (id: any) => t.run((ctx: any) => ctx.db.get(id));
  const all = (table: string) => t.run((ctx: any) => ctx.db.query(table).collect());
  return { ...s, ...ids, post, postAs, find, row, all };
}

test("a scan names the item, session and line, and changes nothing", async () => {
  const w = await world();
  const before = await w.row(w.second);
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.session).toBe("jx7ana1");
  const items = Object.fromEntries(summarize(report).map((s) => [s.item, s]));
  // Line 2 is the third row: `cast read` does not count an empty message.
  expect(items["stripe-live"].lines).toEqual([1, 2]);
  expect(items["stripe-live"].copies).toEqual({ file_change_bodies: 1, pending_messages: 1, conversations: 1 });
  expect(items.letter.lines).toEqual([2]);
  expect(JSON.stringify(report)).not.toContain(STRIPE);
  expect(await w.row(w.second)).toEqual(before);
  expect(await w.all("stored_redactions")).toEqual([]);
});

test("marking replaces only the values, in the message and its copies, and records each", async () => {
  const w = await world();
  const before = await w.row(w.second);
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(await markSession(w.post, report)).toEqual({ changed: report.found.length, stale: 0 });

  const after = await w.row(w.second);
  const { transcript_revision, ...kept } = after;
  expect(kept).toEqual({
    ...before,
    content: `é😀 key ${MARK}, twice ${MARK}. ${"-".repeat(64)}`,
    thinking: `think ${MARK}`,
    tool_calls: [{ id: STRIPE, name: "Bash", input: JSON.stringify({ command: `echo ${MARK}` }) }],
    tool_results: [{ tool_use_id: "a", content: "fine" }, { tool_use_id: "b", content: "got [redacted:known:letter]", is_error: true }],
  });
  expect((await w.row(w.first)).nav_prompt).toBe(true);
  // Open windows refetch: the session's revision moved past both messages'.
  expect((await w.row(w.conv)).transcript_revision).toBe(9);
  expect(transcript_revision).toBe(9);
  expect((await w.row(w.conv)).last_message_preview).toBe(`key ${MARK}`);
  expect((await w.all("message_search_recent"))[0].content).toBe(after.content);
  expect((await w.all("file_change_bodies"))[0].new_content).toBe(`a ${MARK}`);
  // One still on its way to the agent is sent as written.
  expect((await w.all("pending_messages")).map((p: any) => p.content)).toEqual([MARK, STRIPE]);

  const { rows } = await w.post("/cli/vault/stored/history", {});
  expect(rows).toContainEqual(expect.objectContaining({ item: "stripe-live", table: "messages", row_id: w.second, path: "content", line: 2, count: 2, conversation_id: w.conv }));
  expect(rows.length).toBe(report.found.length);
  expect(JSON.stringify(rows)).not.toContain(STRIPE);

  expect((await scanSession(w.post, w.find, "jx7ana1")).found).toEqual([]);
});

test("--since leaves earlier messages out of the scan", async () => {
  const w = await world();
  const report = await scanSession(w.post, w.find, "jx7ana1", 2);
  expect(new Set(report.found.filter((f) => f.table === "messages").map((f) => f.line))).toEqual(new Set([2]));
});

test("a text that changed since the scan, or a path that is not text, is left alone", async () => {
  const w = await world();
  const report = await scanSession(w.post, w.find, "jx7ana1");
  await w.t.run((ctx: any) => ctx.db.patch(w.first, { content: `now ${STRIPE}` }));
  const early = report.found.filter((f) => f.id === w.first);
  expect(await markSession(w.post, { ...report, found: early })).toEqual({ changed: 0, stale: 1 });
  expect((await w.row(w.first)).content).toBe(`now ${STRIPE}`);
  const call = report.found.find((f) => f.path[0] === "tool_calls")!;
  expect(await markSession(w.post, { ...report, found: [{ ...call, path: ["tool_calls", 0, "id"] }] })).toEqual({ changed: 0, stale: 1 });
  expect(await w.all("stored_redactions")).toEqual([]);
});

test("only the session's own account can scan or mark it, and only rows of that session", async () => {
  const w = await world();
  const ben = w.postAs(BEN_TOKEN);
  const report = await scanSession(w.post, w.find, "jx7ana1");
  await expect(scanSession(ben, w.find, "jx7ana1")).rejects.toThrow("No session of yours");
  await expect(markSession(ben, report)).rejects.toThrow("No session of yours");
  const other = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ben, agent_type: "claude_code", session_id: "ben-1", short_id: "jx7ben1", started_at: 1, updated_at: 1, message_count: 1, is_private: true, status: "active" }));
  expect((await markSession(ben, { ...report, conversation_id: other })).changed).toBe(0);
  expect((await w.row(w.first)).content).toBe(`early ${STRIPE}`);
});

test("--passages finds a quoted part of a file, plain or inside a tool call, and leaves the words around it", () => {
  const file = [
    "Dear counsel, we write about the account held at the bank in question.",
    "Holder: R. Vane",
    "It was opened in 2019 and the \"nominee\" named on it has since changed.",
    "Nothing else in this file is quoted by anybody at all, as far as we know.",
  ].join("\n");
  // The feed sends a long file as consecutive pieces.
  const find = passageFinder("letter", file.match(/[\s\S]{1,64}/g)!);
  const cut = (text: string) => find(text).reduceRight((t, s) => `${t.slice(0, s.start)}<${s.name}>${t.slice(s.end)}`, text);
  const lines = file.split("\n");
  expect(cut(`He wrote: ${lines[0].slice(5, 60)}!`)).toBe("He wrote: <letter>!");
  // `cat -n` breaks it by line; a line too short for a passage goes when the text quotes one.
  expect(cut(`1\t${lines[0]}\n2\t${lines[1]}\nmine`)).toBe("1\t<letter>\n2\t<letter>\nmine");
  expect(cut(lines[1])).toBe(lines[1]);
  expect(cut(`${JSON.stringify({ text: `see ${lines[1]}\n${lines[2]} ok` })}`)).toBe('{"text":"see <letter> ok"}');
  expect(cut("we write about the account")).toBe("we write about the account");
});

test("overlapping finds become one mark, named for the widest", () => {
  expect(mergeSpans([{ start: 5, end: 9, name: "a" }, { start: 0, end: 6, name: "b" }, { start: 9, end: 12, name: "a" }, { start: 20, end: 22, name: "a" }]))
    .toEqual([{ start: 0, end: 9, name: "b" }, { start: 9, end: 12, name: "a" }, { start: 20, end: 22, name: "a" }]);
});
