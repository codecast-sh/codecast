// The search for Vault values in messages codecast already stored, driven by
// its script through the routes it calls.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactionValuesOf } from "@codecast/shared/contracts/secrets";
import schema from "./schema";
import { conversationRowPlan } from "./lib/deletionPlans";
import { NOT_THE_SESSIONS, NO_STORED_TEXT, STORED_TABLES, STORED_TEXT, TEXT_FIELDS_LEFT, linksOf } from "./lib/storedText";
import { ANA_TOKEN, BEN_TOKEN, STRIPE, api, seed, useVaultTestEnv } from "./secrets.testkit";
import { finderFor, mergeSpans, passageFinder, run, scanSession, signedInPost, summarize, type Post } from "../scripts/vault-scrub";

useVaultTestEnv();

// Past 16 characters with no space, so the daemon's rules know this line by itself.
const LETTER = "acct-90417-holder-of-record";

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
  expect(items["stripe-live"].copies).toEqual({ file_change_bodies: 1, pending_messages: 2, conversations: 1 });
  expect(items.letter.lines).toEqual([2]);
  expect(JSON.stringify(report)).not.toContain(STRIPE);
  expect(await w.row(w.second)).toEqual(before);
});

test("--since leaves earlier messages out of the scan", async () => {
  const w = await world();
  const report = await scanSession(w.post, w.find, "jx7ana1", 2);
  expect(new Set(report.found.filter((f) => f.table === "messages").map((f) => f.line))).toEqual(new Set([2]));
});

test("only the session's own account can search it", async () => {
  const w = await world();
  await expect(scanSession(w.postAs(BEN_TOKEN), w.find, "jx7ana1")).rejects.toThrow("No session of yours");
});

// A file as the feed sends it (redactionValuesOf): past 8,192 characters, in pieces of 64, then its lines.
const longFile = (...lines: string[]) => [...lines, ...Array.from({ length: 200 }, (_, i) => `Clause ${i} of this letter says ${(i * 7919).toString(36)} and nothing more at all.`)].join("\n");
const pieces = (...contents: string[]) => [...new Set(contents.flatMap((content) => redactionValuesOf("file", { filename: "l.md", content })))];

test("--passages finds a quoted part of a file, plain or inside a tool call, and leaves the words around it", () => {
  const lines = [
    "Dear counsel, we write about the account held at the bank in question.",
    "Holder: R. Vane",
    "It was opened in 2019 and the \"nominee\" named on it has since changed.",
    "Nothing else in this file is quoted by anybody at all, as far as we know.",
  ];
  const values = pieces(longFile(...lines));
  expect(values[0].length).toBe(64);
  const find = passageFinder("letter", values);
  const cut = (text: string) => find(text).reduceRight((t, s) => `${t.slice(0, s.start)}<${s.name}>${t.slice(s.end)}`, text);
  expect(cut(`He wrote: ${lines[0].slice(5, 60)}!`)).toBe("He wrote: <letter>!");
  // `cat -n` breaks it by line; a line too short for a passage goes when the text quotes one.
  expect(cut(`1\t${lines[0]}\n2\t${lines[1]}\nmine`)).toBe("1\t<letter>\n2\t<letter>\nmine");
  expect(cut(lines[1])).toBe(lines[1]);
  expect(cut(`${JSON.stringify({ text: `see ${lines[1]}\n${lines[2]} ok` })}`)).toBe('{"text":"see <letter> ok"}');
  expect(cut("we write about the account")).toBe("we write about the account");
  // Every 45 characters of it are found, across a cut between two pieces too, where it is only possible.
  const file = longFile(...lines);
  const kinds = new Set<boolean>();
  for (let i = 0; i + 45 <= 1_000; i++) {
    const quote = file.slice(i, i + 45);
    const found = find(`\u0001${quote}\u0001`);
    expect(found.length).toBeGreaterThan(0);
    for (const s of found) kinds.add(!!s.possible);
  }
  expect(kinds).toEqual(new Set([true, false]));
  // The last piece reaches back over the one before it.
  for (let i = file.length - 200; i + 45 <= file.length; i++) expect(find(file.slice(i, i + 45)).length).toBeGreaterThan(0);
  // A quote long enough to hold a stretch of one piece is sure, cuts and all.
  expect(find(file.slice(30, 230)).map((s) => [s.start, s.end, s.possible])).toEqual([[0, 200, undefined]]);
});

test("--passages does not state as found a passage made of two values that were never one text", () => {
  const [a, b] = ["the first version ends right here", "and a second one began with these"];
  expect(passageFinder("k", [a, b])(a.slice(-20) + b.slice(0, 20))).toEqual([]);
  // Two versions of a long file: what the second one changed is not joined to the first one's end.
  const values = pieces(longFile("The first of the two letters opens with this line of words."), longFile("Another opening altogether, for the second of the two letters."));
  const find = passageFinder("letter", values);
  const at = values.findIndex((v, i) => i > 0 && v.length === 64 && v.startsWith("Another"));
  expect(at).toBeGreaterThan(0);
  const made = find(values[at - 1].slice(-20) + values[at].slice(0, 20));
  expect(made.map((s) => s.possible)).toEqual([true]);
  expect(summarize([{ table: "messages", id: "m", line: 4, path: ["content"], spans: made }])).toMatchObject([{ item: "letter", possible: true, lines: [4] }]);
  expect(find("so: Another opening altogether, for the second of the two").length).toBe(1);
});

test("--passages finds a quote however often the item repeats part of it", () => {
  const block = "[the same 20 letters";
  const values = [...Array.from({ length: 80 }, (_, i) => `${i} before ${block}${i} after, in one of many lines`), `ab${block}, then the end of it all`];
  const quote = `ab${block}, then the end of it`.slice(0, 41);
  expect(passageFinder("k", values)(`so ${quote}?`)).toEqual([{ name: "k", start: 3, end: 3 + quote.length }]);
});

test("a value two items share is named for both, on its line", async () => {
  const w = await world();
  await w.as(w.ana).action(api.secrets.create, { name: "stripe-copy", kind: "key", payload: { value: STRIPE }, personal: true });
  const out: string[] = [];
  await run(["--session", "jx7ana1", "--json"], w.post, (l) => out.push(l));
  const items = JSON.parse(out.join(""))[0].items;
  const [one, copy] = ["stripe-live", "stripe-copy"].map((n) => items.find((i: any) => i.item === n));
  expect(copy).toEqual({ ...one, item: "stripe-copy" });
  expect(one.lines).toEqual([1, 2]);
  // One inside another too.
  expect(finderFor([{ name: "whole", value: `user:${LETTER}@host` }, { name: "part", value: LETTER }])(`at user:${LETTER}@host`).map((s) => s.name).sort()).toEqual(["part", "whole"]);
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

test("the whole command changes nothing but the Vault's own log of a value's first copy", async () => {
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
  await run(["--session", "jx7ana1"], post, (l) => lines.push(l));
  await run(["--session", "jx7ana1", "--json"], post, (l) => lines.push(l));
  const { secret_events: after, ...rest } = await everything() as any;
  expect(rest).toEqual(before);
  expect(after.slice(0, events.length)).toEqual(events);
  expect(after.slice(events.length).map((e: any) => e.kind)).toEqual(["redaction_sync"]);
  expect([...called].sort()).toEqual(["/cli/vault/redaction-values", "/cli/vault/stored/copyPage", "/cli/vault/stored/linkPage", "/cli/vault/stored/messagePage"]);
  expect(lines.join("\n")).not.toContain(STRIPE);
  await expect(run(["--session", "jx7ana1", "--apply"], post, () => {})).rejects.toThrow("--apply");
  // The server has nothing to mark with either.
  expect(Object.values(await import("./storedRedaction")).every((f: any) => f.isQuery)).toBe(true);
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
  // Past one page, every one is counted.
  await w.t.run(async (ctx: any) => {
    for (let i = 0; i < 1_000; i++) await ctx.db.insert("share_redemptions", { conversation_id: w.conv, user_id: await ctx.db.insert("users", { email: `r${i}@example.com` }), token: "tok-1", created_at: 1 });
  });
  expect((await scanSession(w.post, w.find, "jx7ana1")).link).toEqual({ on: true, opened_by: 1_001 });
});

test("a message cast read gives no line is named by its id, in both formats", async () => {
  const w = await world();
  const id = await w.t.run((ctx: any) => ctx.db.insert("messages", { conversation_id: w.conv, role: "assistant", content: "", thinking: `so ${LETTER}`, timestamp: 9 }));
  const said = async (...more: string[]) => { const out: string[] = []; await run(["--session", "jx7ana1", ...more], w.post, (l) => out.push(l)); return out.join("\n"); };
  expect(await said()).toContain(`lines 2; messages without a line: ${id}`);
  expect(JSON.parse(await said("--json"))[0].items.find((i: any) => i.item === "letter")).toMatchObject({ lines: [2], unnumbered: [id] });
});

test("a machine that is not signed in is told to sign in, after its arguments are checked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vault-scrub-"));
  try {
    for (const config of [null, "{", "{}", JSON.stringify({ convex_url: "https://x.convex.cloud" })]) {
      if (config !== null) writeFileSync(join(dir, "config.json"), config);
      const post = await signedInPost(dir);
      await expect(run([], post, () => {})).rejects.toThrow("Name the sessions");
      await expect(run(["--session", "jx7ana1"], post, () => {})).rejects.toThrow("cast auth");
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("another person's own rows in a session are not read", async () => {
  const w = await world();
  const ids = await w.t.run(async (ctx: any) => {
    const side = (user_id: any) => ctx.db.insert("side_answers", { conversation_id: w.conv, user_id, client_id: "c", question: `is it ${LETTER}`, status: "answered", created_at: 1 });
    return { mine: await side(w.ana), bens: await side(w.ben) };
  });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.others).toBe(1);
  const side = report.found.filter((f) => f.table === "side_answers");
  expect(side.map((f) => f.id)).toEqual([ids.mine]);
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

test("a workflow run is reported once, whichever way it is tied to the session", async () => {
  const w = await world();
  const run = (row: any) => w.t.run((ctx: any) => ctx.db.insert("workflow_runs", { user_id: w.ana, status: "completed", node_statuses: [], created_at: 1, updated_at: 1, ...row }));
  await run({ spawner_conversation_id: w.conv, primary_conversation_id: w.conv, node_statuses: [{ node_id: "n", status: "completed", result_preview: `got ${STRIPE}` }] });
  await run({ primary_conversation_id: w.conv, gate_prompt: `use ${STRIPE}?` });
  await run({ subject_conversation_id: w.conv, fail_reason: `no ${STRIPE}` });
  const report = await scanSession(w.post, w.find, "jx7ana1");
  expect(report.elsewhere.filter((f) => f.table === "workflow_runs").map((f) => [f.table, f.path[0]]).sort()).toEqual([["workflow_runs", "fail_reason"], ["workflow_runs", "gate_prompt"], ["workflow_runs", "node_statuses"]]);
});

test("a value in the copies the session keeps is found, and one in a decision card is listed apart", async () => {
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
  expect(report.elsewhere.map((f) => f.table)).toEqual(["session_decisions"]);
  expect(summarize(report.found).find((s) => s.item === "stripe-live")!.copies).toMatchObject({ user_sends: 1, thread_state_events: 1, conversation_git_diffs: 1, conversations: 2 });
});

test("a message holding a NUL character is searched like any other", async () => {
  const w = await world();
  await w.t.run((ctx: any) => ctx.db.patch(w.first, { content: `a\u0000b 0\u0000 ${STRIPE}` }));
  const { spans } = (await scanSession(w.post, w.find, "jx7ana1")).found.find((f) => f.id === w.first)!;
  expect(spans).toEqual([{ start: 7, end: 7 + STRIPE.length, name: "stripe-live" }]);
});

test("an item's overlapping finds become one, and another item's stay beside them", () => {
  expect(mergeSpans([{ start: 5, end: 9, name: "a" }, { start: 0, end: 6, name: "b" }, { start: 9, end: 12, name: "a" }, { start: 20, end: 22, name: "a" }]))
    .toEqual([{ start: 0, end: 6, name: "b" }, { start: 5, end: 12, name: "a" }, { start: 20, end: 22, name: "a" }]);
});
