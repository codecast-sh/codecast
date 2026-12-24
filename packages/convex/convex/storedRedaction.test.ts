// `vault scrub`: Vault values taken out of messages codecast already stored,
// driven by its script through the routes it calls.
import { expect, test } from "bun:test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { applyMirrorPlan, planMirrorAdvance } from "./searchMirror";
import { conversationRowPlan } from "./lib/deletionPlans";
import { NOT_THE_SESSIONS, NO_STORED_TEXT, STORED_TABLES, STORED_TEXT, TEXT_FIELDS_LEFT, linksOf } from "./lib/storedText";
import { ANA_TOKEN, BEN_TOKEN, STRIPE, api, seed, useVaultTestEnv } from "./secrets.testkit";
import { finderFor, markSession, mergeSpans, passageFinder, run, scanSession, summarize, type Post } from "../scripts/vault-scrub";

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
  const items = Object.fromEntries(summarize(report.found).map((s) => [s.item, s]));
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

test("every table a session owns is searched, or left out with a reason", () => {
  const tables = (schema as any).tables;
  const plan = conversationRowPlan();
  const owned = [...new Set([...plan, ...plan.filter((n) => n.table === "messages").flatMap((n) => n.children ?? [])].map((n) => n.table))];
  expect(owned.length).toBeGreaterThan(50);
  expect(owned.filter((t) => !(t in STORED_TEXT) && !(t in NO_STORED_TEXT))).toEqual([]);
  expect(Object.keys(NO_STORED_TEXT).filter((t) => t in STORED_TEXT || !owned.includes(t))).toEqual([]);
  for (const t of STORED_TABLES) {
    const { fields } = STORED_TEXT[t];
    const known = Object.keys(tables[t].validator.fields);
    if (fields !== true) expect(Object.keys(fields).filter((f) => !known.includes(f))).toEqual([]);
    if (t !== "conversations") for (const { index, field } of linksOf(t)) expect(tables[t].indexes.find((i: any) => i.indexDescriptor === index)?.fields[0]).toBe(field);
  }
});

test("every other table that names a session or a message says why it is not searched", () => {
  const names = (v: any, key = ""): boolean => {
    if (!v) return false;
    if (v.kind === "id") return ["conversations", "messages"].includes(v.tableName);
    if (v.kind === "object") return Object.entries<any>(v.fields).some(([k, f]) => names(f, k));
    if (v.kind === "union") return v.members.some((m: any) => names(m, key));
    if (v.kind === "array" || v.kind === "record") return names(v.element ?? v.value, key);
    return v.kind === "string" && /conversation_id$/.test(key);
  };
  const others = Object.entries<any>((schema as any).tables).filter(([t, table]) => !(t in STORED_TEXT) && !(t in NO_STORED_TEXT) && names(table.validator)).map(([t]) => t);
  expect(Object.values(NOT_THE_SESSIONS).flat().sort()).toEqual(others.sort());
  for (const t of STORED_TABLES) {
    const person = (STORED_TEXT[t] as { private?: string }).private;
    if (person) expect(Object.keys((schema as any).tables[t].validator.fields)).toContain(person);
  }
});

test("a dry run calls only reads, and changes nothing but the Vault's own log of a value's first copy", async () => {
  const w = await world();
  await w.as(w.ana).action(api.secrets.create, { name: "never-sent", kind: "key", payload: { value: "zq-81-never-sent-before" }, personal: true });
  const everything = async () => {
    const out: Record<string, unknown> = {};
    for (const t of Object.keys((schema as any).tables)) out[t] = await w.all(t);
    return out;
  };
  const called = new Set<string>();
  const post: Post = (route, body) => (called.add(route), w.post(route, body));
  const lines: string[] = [];
  const { secret_events: events, ...before } = await everything() as any;
  expect(await run(["--session", "jx7ana1"], post, (l) => lines.push(l))).toBe(true);
  expect(await run(["--session", "jx7ana1", "--json"], post, (l) => lines.push(l))).toBe(true);
  const { secret_events: after, ...rest } = await everything() as any;
  expect(rest).toEqual(before);
  expect(after.slice(0, events.length)).toEqual(events);
  expect(after.slice(events.length).map((e: any) => e.kind)).toEqual(["redaction_sync"]);
  expect([...called].sort()).toEqual(["/cli/vault/redaction-values", "/cli/vault/stored/copyPage", "/cli/vault/stored/messagePage"]);
  expect(lines.join("\n")).toContain("Nothing was changed");
  expect(lines.join("\n")).not.toContain(STRIPE);
  // Only the flag marks.
  await run(["--session", "jx7ana1", "--apply"], post, () => {});
  expect(called.has("/cli/vault/stored/mark")).toBe(true);
  expect((await w.row(w.first)).content).toBe(`early ${MARK}`);
});

test("the report says whether the share link is on and how many people opened it, not who", async () => {
  const w = await world();
  expect((await scanSession(w.post, w.find, "jx7ana1")).link).toEqual({ on: false, opened_by: 0 });
  await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.conv, { share_token: "tok-1" });
    await ctx.db.insert("share_redemptions", { conversation_id: w.conv, user_id: w.ben, token: "tok-1", created_at: 1 });
  });
  const lines: string[] = [];
  await run(["--session", "jx7ana1"], w.post, (l) => lines.push(l));
  expect(lines[0]).toContain("share link on, opened signed in by 1");
  expect(lines.join("\n")).not.toContain(w.ben);
});

test("another person's own rows in a session are neither read nor marked", async () => {
  const w = await world();
  const ids = await w.t.run(async (ctx: any) => {
    const side = (user_id: any) => ctx.db.insert("side_answers", { conversation_id: w.conv, user_id, client_id: "c", question: `is it ${LETTER}`, status: "answered", created_at: 1 });
    return { mine: await side(w.ana), bens: await side(w.ben) };
  });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.others).toBe(1);
  const side = report.found.filter((f) => f.table === "side_answers");
  expect(side.map((f) => f.id)).toEqual([ids.mine]);
  expect(await markSession(w.post, { ...report, found: [{ ...side[0], id: ids.bens }] })).toEqual({ changed: 0, stale: 1 });
  expect((await w.row(ids.bens)).question).toBe(`is it ${LETTER}`);
});

test("a message that may still be sent is reported and left as written", async () => {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    for (const status of ["failed", "undeliverable", "held", "injected", "cancelled"]) await ctx.db.insert("pending_messages", { conversation_id: w.conv, from_user_id: w.ana, content: `${status} ${LETTER}`, status, created_at: 1, retry_count: 0 });
  });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.elsewhere.filter((f) => f.table === "pending_messages").length).toBe(5);
  await markSession(w.post, report);
  expect((await markSession(w.post, { ...report, found: report.elsewhere })).changed).toBe(0);
  const now = (await w.all("pending_messages")).map((p: any) => p.content).filter((c: string) => c.includes(LETTER)).map((c: string) => c.split(" ")[0]);
  expect(now.sort()).toEqual(["failed", "held", "injected", "undeliverable"]);
});

test("a value of few characters is found, and a file's separators are not", () => {
  const find = finderFor([{ name: "k", value: "abcabcabcabcabcabcabcabc" }, { name: "f", value: "-".repeat(64) }, { name: "f", value: "the whole file, as it is" }, { name: "odd", value: "-=-=-=-=-=-=-=-=" }]);
  expect(find(`x abcabcabcabcabcabcabcabc ${"-".repeat(64)} -=-=-=-=-=-=-=-=`).map((s) => s.name)).toEqual(["k", "odd"]);
});

test("every field of a searched table that can hold text is searched, or left out with a reason", () => {
  const holdsText = (v: any): boolean => {
    if (!v) return false;
    if (["string", "any", "record"].includes(v.kind)) return true;
    if (v.kind === "array") return holdsText(v.element);
    if (v.kind === "object") return Object.values(v.fields).some(holdsText);
    return v.kind === "union" && v.members.some(holdsText);
  };
  // The keys inside a field whose own strings count, as storedText's walk names them.
  const keysOf = (v: any, key: string, out: Set<string>): Set<string> => {
    if (["string", "any", "record"].includes(v.kind)) out.add(key);
    if (v.kind === "array") keysOf(v.element, key, out);
    if (v.kind === "object") for (const [k, f] of Object.entries<any>(v.fields)) keysOf(f, k, out);
    if (v.kind === "union") for (const m of v.members) keysOf(m, key, out);
    return out;
  };
  for (const table of STORED_TABLES) {
    const fields = STORED_TEXT[table].fields as Record<string, readonly string[] | true> | true;
    if (fields === true) continue;
    const schemaFields = (schema as any).tables[table].validator.fields;
    const unsearched = Object.keys(schemaFields).filter((f) => holdsText(schemaFields[f])).flatMap((f) => {
      const keys = fields[f];
      if (keys === true) return [];
      return keys ? [...keysOf(schemaFields[f], f, new Set())].filter((k) => !keys.includes(k)).map((k) => `${f}.${k}`) : [f];
    });
    const left = Object.values(TEXT_FIELDS_LEFT[table] ?? {}).flat();
    expect({ table, fields: unsearched.sort() }).toEqual({ table, fields: left.sort() });
  }
});

test("text the server copied from a transcript as it came in is marked, and the sync log's copy with it", async () => {
  const w = await world();
  const input = JSON.stringify({ delaySeconds: 600, prompt: `look at ${STRIPE}`, reason: `wait for ${STRIPE}` });
  const now = Date.now();
  await w.t.mutation(api.messages.addMessages, {
    api_token: ANA_TOKEN, conversation_id: w.conv,
    messages: [
      { role: "user", content: `use ${STRIPE}`, message_uuid: "u-1", timestamp: now },
      { role: "assistant", content: "ok", message_uuid: "u-2", timestamp: now + 1, tool_calls: [{ id: "t", name: "ScheduleWakeup", input }] },
    ],
  });
  await w.t.run((ctx: any) => ctx.db.insert("public_conversations", { conversation_id: w.conv, user_id: w.ana, title: "t", preview_text: `use ${STRIPE}`, agent_type: "claude_code", message_count: 1, created_at: 1, view_count: 0 }));
  // The sync log is written by a scheduled job a moment after the change.
  const synced = async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await w.t.finishInProgressScheduledFunctions();
    return JSON.stringify(await w.all("sync_actions"));
  };
  expect((await w.row(w.conv)).loop_state.prompt).toContain(STRIPE);
  expect(await synced()).toContain(STRIPE);
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  expect((await w.row(w.conv)).loop_state).toMatchObject({ prompt: `look at ${MARK}`, reason: `wait for ${MARK}` });
  expect(await synced()).toContain(MARK);
  // Nothing stored holds the value but the message still on its way and the tool call's own id, both left on purpose (world()).
  const holding: string[] = [];
  for (const table of Object.keys((schema as any).tables)) for (const row of await w.all(table)) if (JSON.stringify(row).includes(STRIPE)) holding.push(table);
  expect(holding.sort()).toEqual(["messages", "pending_messages"]);
  // The jobs a new turn schedules (a title, a status check up to half a minute on) are not this test's to wait for.
  await w.t.run(async (ctx: any) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

test("a marked message stays marked when a daemon sends it again, and still takes what is new in it", async () => {
  const w = await world();
  const quote = "we write about the account held at the bank in question, as agreed";
  const find = passageFinder("letter", [`Dear counsel, ${quote}. Yours.`]);
  const now = Date.now();
  const result = (id: string, content: string) => ({ tool_use_id: id, content });
  const turn = {
    role: "assistant", message_uuid: "a-1", timestamp: now, content: `It says: ${quote}!`, thinking: `so ${quote}`,
    tool_calls: [{ id: "c1", name: "Write", input: JSON.stringify({ file_path: "/tmp/l.md", content: `x ${quote}` }) }],
    tool_results: [result("c1", `wrote ${quote}`)],
  };
  const ask = { role: "user", message_uuid: "u-1", timestamp: now - 1, content: `Send ${quote}` };
  const send = (messages: any[]) => w.t.mutation(api.messages.addMessages, { api_token: ANA_TOKEN, conversation_id: w.conv, messages });
  await send([ask, turn]);
  await markSession(w.post, await scanSession(w.post, find, "jx7ana1"));
  const stored = async () => (await w.all("messages")).find((m: any) => m.message_uuid === "a-1");
  const marked = await stored();
  expect(marked.content).toBe("It says: [redacted:known:letter]!");

  await send([ask, turn]);
  expect(await stored()).toEqual(marked);
  // The one-message path the daemon falls back to.
  await w.t.mutation(api.messages.addMessage, { api_token: ANA_TOKEN, conversation_id: w.conv, ...turn });
  expect(await stored()).toEqual(marked);
  // A result that arrived since is stored, though it now stands before the marked one.
  await send([{ ...turn, model: "m2", tool_results: [result("c0", "new"), ...turn.tool_results] }]);
  expect(await stored()).toMatchObject({ content: marked.content, model: "m2", tool_results: [result("c0", "new"), result("c1", "wrote [redacted:known:letter]")] });

  const holding: string[] = [];
  for (const table of Object.keys((schema as any).tables)) for (const row of await w.all(table)) if (JSON.stringify(row).includes(quote)) holding.push(table);
  expect(holding.filter((t) => t !== "sync_actions")).toEqual([]);
  expect((await scanSession(w.post, find, "jx7ana1")).found).toEqual([]);
  await w.t.run(async (ctx: any) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

test("a marked text still being written keeps its marks and takes the words added to it", async () => {
  const w = await world();
  const send = (row: any) => w.t.mutation(api.messages.addMessages, { api_token: ANA_TOKEN, conversation_id: w.conv, messages: [{ role: "assistant", message_uuid: "g-1", timestamp: Date.now(), ...row }] });
  const turn = (value: string, more = "", done = "") => ({ content: `The holder is ${value}. Next I${more}`, tool_results: [{ tool_use_id: "r", content: `${value} running${done}` }] });
  const scrub = async () => markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  const stored = async () => {
    const m = (await w.all("messages")).find((r: any) => r.message_uuid === "g-1");
    return { content: m.content, tool_results: m.tool_results };
  };
  const M = "[redacted:known:letter]";
  await send(turn(LETTER));
  await scrub();
  expect(await stored()).toEqual(turn(M));
  await send(turn(LETTER, " will rotate it", " done"));
  expect(await stored()).toEqual(turn(M, " will rotate it", " done"));
  // A daemon that holds its Vault list by now masks the value itself.
  await send(turn(M, " will rotate it, then", " done, exit 0"));
  expect(await stored()).toEqual(turn(M, " will rotate it, then", " done, exit 0"));
  // A value in the added words is a later scan's, and its mark holds beside the first.
  await send(turn(LETTER, ` use ${LETTER}`));
  await scrub();
  await send(turn(LETTER, ` use ${LETTER} now`));
  expect(await stored()).toEqual(turn(M, ` use ${M} now`));
  // An older version that only the first mark fits does not bring back what the second took out.
  await send(turn(LETTER, ` use ${LETTER}`.slice(0, -1)));
  await send(turn(LETTER, ` see ${LETTER}`));
  expect((await stored()).content).toBe(turn(M, ` use ${M} now`).content);
  // Words that are neither what was marked nor more of it are not let in.
  await send(turn(`x ${LETTER}`));
  expect((await stored()).content).toBe(turn(M, ` use ${M} now`).content);
  await w.t.run(async (ctx: any) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

test("a mark in a hosted session leaves its other turns their raw arguments and signatures, and drops the signature of thinking it changed", async () => {
  const w = await world();
  const write = (message_uuid: string, row: any) => w.t.mutation(internal.messages.writeHostedMessages, { conversation_id: w.conv, messages: [{ role: "assistant", message_uuid, timestamp: Date.now(), ...row }] });
  await w.t.run((ctx: any) => ctx.db.patch(w.conv, { agent_type: "codecast" }));
  const marked = { content: "ok", thinking: `so ${LETTER}`, thinking_signature: "sig-1" };
  await write("h-1", marked);
  expect((await w.all("message_thinking")).length).toBe(1);
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  expect(await w.all("message_thinking")).toEqual([]);
  await write("h-1", marked);
  expect(await w.all("message_thinking")).toEqual([]);

  // A new call with the same arguments as a marked one runs with them.
  const same = JSON.stringify({ text: LETTER });
  await write("h-4", { tool_calls: [{ id: "a", name: "send", input: same }] });
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  await write("h-5", { tool_calls: [{ id: "b", name: "send", input: same }] });
  const inputOf = async (uuid: string) => (await w.all("messages")).find((m: any) => m.message_uuid === uuid).tool_calls[0].input;
  expect(await inputOf("h-4")).not.toContain(LETTER);
  expect(await inputOf("h-5")).toBe(same);
  // One written by a turn still going is left until the turn ends.
  const turn = await w.t.run((ctx: any) => ctx.db.insert("assistant_turns", { conversation_id: w.conv, user_id: w.ana, status: "running", cost_reserved_usd: 0 }));
  await write("h-6", { tool_calls: [{ id: "d", name: "send", input: same }] });
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  expect(await inputOf("h-6")).toBe(same);
  await w.t.run((ctx: any) => ctx.db.delete(turn));

  const input = JSON.stringify({ command: `echo ${STRIPE}` });
  await write("h-2", { thinking: `use ${STRIPE}`, thinking_signature: "sig-2", tool_calls: [{ id: "c", name: "Bash", input }] });
  await write("h-3", { content: "ok", thinking: "plain", thinking_signature: "sig-3" });
  expect((await w.all("message_tool_inputs")).map((r: any) => r.inputs)).toEqual([[{ id: "c", input }]]);
  // Redaction changed the first one's thinking, so its signature is dropped as it is without a mark.
  expect((await w.all("message_thinking")).map((r: any) => r.signature)).toEqual(["sig-3"]);
  await w.t.run(async (ctx: any) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

test("a hosted call waiting for approval keeps its arguments until it has run", async () => {
  const w = await world();
  const input = JSON.stringify({ text: LETTER });
  const { id, turn } = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.conv, { agent_type: "codecast" });
    const id = await ctx.db.insert("messages", { conversation_id: w.conv, role: "assistant", timestamp: 9, content: `ask ${LETTER}`, tool_calls: [{ id: "c1", name: "send", input }, { id: "c2", name: "send", input }] });
    const decision_id = await ctx.db.insert("session_decisions", { conversation_id: w.conv, user_id: w.ana, short_id: "sd-1", question: "Send?", options: [], status: "pending", created_at: 1, updated_at: 1 });
    const turn = await ctx.db.insert("assistant_turns", { conversation_id: w.conv, user_id: w.ana, status: "done", cost_reserved_usd: 0, pending_call: { tool_call_id: "c1", tool: "send", args: {}, decision_id } });
    return { id, turn };
  });
  const free = await scanSession(w.post, w.find, "jx7ana1"); // what a scan just before the ask found
  const setStatus = (status: string) => w.t.run((ctx: any) => ctx.db.patch(turn, { status }));
  const inputs = async () => (await w.row(id)).tool_calls.map((c: any) => c.input);

  await setStatus("waiting");
  await markSession(w.post, free);
  expect((await w.row(id)).content).toBe("ask [redacted:known:letter]");
  expect(await inputs()).toEqual([input, input]);
  // Approved: the next turn is about to run it.
  await setStatus("done");
  const next = await w.t.run((ctx: any) => ctx.db.insert("assistant_turns", { conversation_id: w.conv, user_id: w.ana, status: "running", cost_reserved_usd: 0, continues: turn }));
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  expect(await inputs()).toEqual([input, input]);
  await w.t.run((ctx: any) => ctx.db.patch(next, { status: "done" }));
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  expect((await inputs()).join()).not.toContain(LETTER);
});

test("a marked user message sent again under another id is dropped as the repeat it is", async () => {
  const w = await world();
  const now = Date.now();
  const send = (message_uuid: string, timestamp = now) => w.t.mutation(api.messages.addMessages, { api_token: ANA_TOKEN, conversation_id: w.conv, messages: [{ role: "user", message_uuid, timestamp, content: `use ${LETTER}` }] });
  await send("u-1");
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  await send("u-2");
  const said = async () => (await w.all("messages")).filter((m: any) => m.message_uuid?.startsWith("u-")).map((m: any) => m.content);
  expect(await said()).toEqual(["use [redacted:known:letter]"]);
  // An answer sent again under a new id with more after it: a short one, and one past the length its start is looked up by.
  const long = "word ".repeat(20);
  for (const [id, lead] of [["u-4", ""], ["u-5", long]]) {
    const answer = (message_uuid: string, more = "") => w.t.mutation(api.messages.addMessages, { api_token: ANA_TOKEN, conversation_id: w.conv, messages: [{ role: "assistant", message_uuid, timestamp: now, content: `${lead}use ${LETTER}${more}` }] });
    await answer(id);
    await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
    await answer(`${id}-again`, " and more");
    expect((await said()).at(-1)).toBe(`${lead}use [redacted:known:letter] and more`);
    await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("messages").collect()) if (m.message_uuid?.startsWith(id)) await ctx.db.delete(m._id); });
  }
  // Too late to be a repeat, so it is stored, marked.
  await send("u-3", now + 600_000);
  expect(await said()).toEqual(["use [redacted:known:letter]", "use [redacted:known:letter]"]);
  expect((await w.post("/cli/vault/stored/history", {})).rows.some((r: any) => "was" in r)).toBe(false);
  await w.t.run(async (ctx: any) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

test("an answer sent again under a new id stays marked however it grows after", async () => {
  const w = await world();
  const now = Date.now();
  const send = (message_uuid: string, content: string) => w.t.mutation(api.messages.addMessages, { api_token: ANA_TOKEN, conversation_id: w.conv, messages: [{ role: "assistant", message_uuid, timestamp: now, content }] });
  const said = async (uuid: string) => (await w.all("messages")).find((m: any) => m.message_uuid === uuid).content;
  const M = "[redacted:known:letter]";
  for (const lead of ["", "word ".repeat(20)]) {
    const id = `g${lead.length}`;
    const whole = `${lead}use ${LETTER} for this one`;
    await send(id, whole);
    await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
    // Word by word, and from a beginning too short to know.
    for (const more of ["", " and", " and more", " and more words"]) {
      await send(`${id}-again`, whole + more);
      expect(await said(`${id}-again`)).toBe(`${lead}use ${M} for this one${more}`);
    }
    for (const [text, stored] of [[whole.slice(0, 3), whole.slice(0, 3)], [`${lead}use ${LETTER}`, `${lead}use ${M}`], [`${lead}use ${LETTER} for`, `${lead}use ${M} for`], [`${whole} and`, `${lead}use ${M} for this one and`]]) {
      await send(`${id}-short`, text);
      expect(await said(`${id}-short`)).toBe(stored);
    }
  }
  await w.t.run(async (ctx: any) => {
    for (const job of await ctx.db.system.query("_scheduled_functions").collect()) if (job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
  });
});

test("a search copy planned before a mark and written after it holds the marked text", async () => {
  for (const copied of [true, false]) {
    const w = await world();
    if (!copied) await w.t.run(async (ctx: any) => { for (const r of await ctx.db.query("message_search_recent").collect()) await ctx.db.delete(r._id); });
    const plan = await w.t.run((ctx: any) => planMirrorAdvance(ctx, { now: Date.now() + 3_600_000 }));
    expect(JSON.stringify(plan)).toContain(STRIPE);
    await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
    await w.t.run((ctx: any) => applyMirrorPlan(ctx, plan));
    const copies = await w.all("message_search_recent");
    expect(copies.length).toBe(2);
    expect(JSON.stringify(copies)).not.toContain(STRIPE);
    expect(copies.map((c: any) => c.content).sort()).toEqual([(await w.row(w.first)).content, (await w.row(w.second)).content].sort());
  }
});

test("a search copy left behind by an earlier mark is found and marked", async () => {
  const w = await world();
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  await w.t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("message_search_recent").first())._id, { content: `key ${STRIPE}` }));
  const left = await scanSession(w.post, w.find, "jx7ana1");
  expect(left.found.map((f) => f.table)).toEqual(["message_search_recent"]);
  await markSession(w.post, left);
  expect((await w.all("message_search_recent"))[0].content).toBe(`key ${MARK}`);
});

test("an unsent draft, and a denial its agent may still collect, are reported and left as written", async () => {
  const w = await world();
  const ids = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.conv, { draft_message: `tell them ${LETTER}` });
    const deny = (resolved_at: number) => ctx.db.insert("pending_permissions", { conversation_id: w.conv, session_id: "s", tool_name: "Bash", arguments_preview: `echo ${LETTER}`, status: "denied", deny_message: `not ${LETTER}`, created_at: 1, resolved_at });
    return { now: await deny(Date.now()), old: await deny(Date.now() - 30 * 86_400_000) };
  });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.elsewhere.filter((f) => f.table !== "pending_messages").map((f) => f.path[0]).sort()).toEqual(["deny_message", "draft_message"]);
  await markSession(w.post, report);
  expect((await markSession(w.post, { ...report, found: report.elsewhere })).changed).toBe(0);
  expect((await w.row(w.conv)).draft_message).toBe(`tell them ${LETTER}`);
  expect(await w.row(ids.now)).toMatchObject({ arguments_preview: "echo [redacted:known:letter]", deny_message: `not ${LETTER}` });
  expect((await w.row(ids.old)).deny_message).toBe("not [redacted:known:letter]");
});

test("a workflow run is reported once, whichever way it is tied to the session", async () => {
  const w = await world();
  const run = (row: any) => w.t.run((ctx: any) => ctx.db.insert("workflow_runs", { user_id: w.ana, status: "completed", node_statuses: [], created_at: 1, updated_at: 1, ...row }));
  await run({ spawner_conversation_id: w.conv, primary_conversation_id: w.conv, node_statuses: [{ node_id: "n", status: "completed", result_preview: `got ${STRIPE}` }] });
  await run({ primary_conversation_id: w.conv, gate_prompt: `use ${STRIPE}?` });
  await run({ subject_conversation_id: w.conv, fail_reason: `no ${STRIPE}` });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.elsewhere.filter((f) => f.table === "workflow_runs").map((f) => [f.table, f.path[0]]).sort()).toEqual([["workflow_runs", "fail_reason"], ["workflow_runs", "gate_prompt"], ["workflow_runs", "node_statuses"]]);
});

test("a value in the copies the session keeps is marked, and one in a decision card is reported and left", async () => {
  const w = await world();
  await w.t.run(async (ctx: any) => {
    const by = { conversation_id: w.conv };
    await ctx.db.insert("user_sends", { ...by, message_id: w.first, user_id: w.ana, text: `sent ${STRIPE}`, timestamp: 1 });
    await ctx.db.insert("thread_state_events", { ...by, user_id: w.ana, text: `at ${STRIPE}`, at: 1 });
    await ctx.db.insert("conversation_git_diffs", { ...by, git_diff: `+${STRIPE}` });
    await ctx.db.insert("session_decisions", { ...by, user_id: w.ana, short_id: "sd-1", question: `Use ${STRIPE}?`, options: [], status: "answered", created_at: 1, updated_at: 1 });
    await ctx.db.patch(w.conv, { activity: { text: `searching for ${STRIPE}`, tool: "Grep", at: 1 } });
  });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.elsewhere.map((f) => f.table)).toEqual(["pending_messages", "session_decisions"]);
  expect((await markSession(w.post, report)).stale).toBe(0);
  expect((await w.all("user_sends"))[0].text).toBe(`sent ${MARK}`);
  expect((await w.all("thread_state_events"))[0].text).toBe(`at ${MARK}`);
  expect((await w.all("conversation_git_diffs"))[0].git_diff).toBe(`+${MARK}`);
  expect((await w.row(w.conv)).activity).toEqual({ text: `searching for ${MARK}`, tool: "Grep", at: 1 });
  // The server refuses it too.
  expect(await markSession(w.post, { ...report, found: report.elsewhere })).toEqual({ changed: 0, stale: 2 });
  const after = await scanSession(w.post, w.find, "jx7ana1");
  expect([after.found.length, after.elsewhere.length]).toEqual([0, 2]);
});

test("a message holding a NUL character is searched and marked like any other", async () => {
  const w = await world();
  await w.t.run((ctx: any) => ctx.db.patch(w.first, { content: `a\u0000b 0\u0000 ${STRIPE}` }));
  await markSession(w.post, await scanSession(w.post, w.find, "jx7ana1"));
  expect((await w.row(w.first)).content).toBe(`a\u0000b 0\u0000 ${MARK}`);
});

test("a batch stays under the size one call may rewrite", async () => {
  const sent: number[] = [];
  const post: Post = async (_route, body) => (sent.push((body.edits as any[]).length), { changed: (body.edits as any[]).length, stale: 0 });
  const found = [900_000, 900_000, 900_000, 3_000_000, 10].map((size, i) => ({ table: "file_change_bodies" as const, id: `r${i}`, path: ["new_content"], hash: "h", spans: [], size }));
  expect(await markSession(post, { session: "s", conversation_id: "c", found, elsewhere: [] })).toEqual({ changed: 5, stale: 0 });
  expect(sent).toEqual([2, 1, 1, 1]);
});

test("overlapping finds become one mark, named for the widest", () => {
  expect(mergeSpans([{ start: 5, end: 9, name: "a" }, { start: 0, end: 6, name: "b" }, { start: 9, end: 12, name: "a" }, { start: 20, end: 22, name: "a" }]))
    .toEqual([{ start: 0, end: 9, name: "b" }, { start: 9, end: 12, name: "a" }, { start: 20, end: 22, name: "a" }]);
});
