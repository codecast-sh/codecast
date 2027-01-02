import { expect, setDefaultTimeout, test } from "bun:test";
import { MUTATIONS_LEFT_OUT, storedMarkers, sweepMutations, sweepQueries, sweepWorld } from "./hideEmail.sweep.testkit";
import { KNOWN_LEAKS, KNOWN_LEAKS_BY_HAND, KNOWN_STORED } from "./hideEmail.sweep.known.testkit";

setDefaultTimeout(240_000);

const report = (name: string, r: { functions: number; calls: number; answered: number; nonEmpty: number; neverAnswered: string[]; alwaysEmpty: string[]; leaks: Map<string, string> }) =>
  console.log(`sweep ${name}: ${r.functions} public functions, ${r.calls} calls, ${r.answered} answered, ${r.nonEmpty} with something in them, ${r.neverAnswered.length} never answered, ${r.alwaysEmpty.length} only ever empty, ${r.leaks.size} with the address`);

// Counts it has to keep reaching. A floor, not a target: a fill or an argument builder that stops reaching functions
// makes the sweep find nothing, and finding nothing must not read as clean.
const FLOOR = { tables: 395, functions: 820, answered: 9000, nonEmpty: 1400 };

test("no answer and no stored value is left on the known list", () => {
  expect(KNOWN_LEAKS).toEqual([]);
  expect(KNOWN_STORED).toEqual([]);
});

test("a person who hides her address is in no public query's answer, for anyone who asks", async () => {
  const sw = await sweepWorld();
  const r = await sweepQueries(sw);
  report("queries", r);
  console.log(`sweep fill: ${sw.filled} of ${sw.tables} tables hold a row`);
  expect(sw.filled).toBeGreaterThanOrEqual(FLOOR.tables);
  expect(r.functions).toBeGreaterThanOrEqual(FLOOR.functions);
  expect(r.answered).toBeGreaterThanOrEqual(FLOOR.answered);
  expect(r.nonEmpty).toBeGreaterThanOrEqual(FLOOR.nonEmpty);
  const found = [...r.leaks.keys()].sort();
  const unknown = found.filter((k) => !KNOWN_LEAKS.includes(k));
  const fixed = KNOWN_LEAKS.filter((k) => !r.leaks.has(k));
  expect(unknown.map((k) => `${k} -> ${r.leaks.get(k)}`)).toEqual([]);
  expect(fixed).toEqual([]);
});

test("a co-owner of her session is not given her address either", async () => {
  const sw = await sweepWorld({ coOwner: true });
  const r = await sweepQueries(sw);
  const unknown = [...r.leaks.keys()].filter((k) => !KNOWN_LEAKS.includes(k));
  expect(unknown.map((k) => `${k} -> ${r.leaks.get(k)}`)).toEqual([]);
});

test("a name that is her address is replaced when she turns the setting on, and no answer returns it", async () => {
  const sw = await sweepWorld({ viaSetting: true });
  expect(await sw.w.t.run(async (ctx: any) => (await ctx.db.get(sw.w.mia)).name ?? null)).toBe("Teammate");
  const r = await sweepQueries(sw);
  expect([...r.leaks].map(([k, v]) => `${k} -> ${v}`)).toEqual([]);
});

test("the push outbox is reached, and nothing a recipient with a push token is sent holds her address", async () => {
  const sw = await sweepWorld({ viaSetting: true });
  const r = await sweepMutations(sw);
  const outbox = await sw.w.t.run(async (ctx: any) => (await ctx.db.query("push_outbox").collect()).length);
  expect(outbox).toBeGreaterThanOrEqual(1);
  const stored = (await storedMarkers(sw)).filter((s) => ![...OWN_ADDRESS_STORED, ...DRAWER_STORED].some((rx) => rx.test(s)));
  expect(stored.filter((s) => /^push_outbox\./.test(s))).toEqual([]);
  expect([...r.leaks].map(([k, v]) => `${k} -> ${v}`)).toEqual([]);
});

// Her shared login in each state it can be in when a teammate reads: her address, the part before the @ and the profile
// name a machine makes of it (`pool-mia.cole`) are in nothing a teammate asks for, with the share alive, taken back,
// or its copy gone from his machine, and with a command's answer, a pinned session and a recorded decision naming it.
for (const pool of ["unshared", "removed", "copyGone"] as const) {
  test(`her shared login is in no public query's answer once ${pool === "copyGone" ? "its copy left the machine" : pool === "removed" ? "it is taken back and its copy removed" : "it is taken back"}`, async () => {
    const sw = await sweepWorld({ pool });
    const r = await sweepQueries(sw);
    const unknown = [...r.leaks.keys()].filter((k) => !KNOWN_LEAKS.includes(k));
    expect(unknown.map((k) => `${k} -> ${r.leaks.get(k)}`)).toEqual([]);
  });
}

// What the person's own address is stored for: the code mailed to her, and the job that mails it. An invite is mailed to
// the address it was written for, which the invitee typed or was given, and goes to nobody else.
const OWN_ADDRESS_STORED = [/^work_email_codes\.email=/, /^JOB .*deliverWorkEmailCode\./, /^JOB .*sendPasswordChanged\./, /^JOB emails\/send:sendTeamInvite\.(\d+\.)?to=/];

// A teammate who switches onto a pooled copy of her account stores the real login for his own daemon: the command it
// runs (read by the daemon of that machine only), the sign-in flow on his device row and the profile his session is
// pinned to. The sync log hides the pin from everyone but the session's person, and the lists name the copy by her name.
// The profile and account a session runs on, as its person's change is staged for the sync log. The log hands them to that
// person alone and a pooled login to those who read it (syncLog OWNER_ONLY_CARGO_FIELDS, through projectAction).
// A start error that names the account is staged the same way, and projectAction gives everyone else a fixed text for it.
const SESSION_OWNER_ONLY = /^(sync_actions\.patch|sync_outbox\.cargo\.patch)\.(cc_account|cc_account_model_pin|claude_profile|codex_account|codex_profile|opencode_profile|session_error)(\.|=|$)/;

// A start error that names the session's account is stored on its row as the machine wrote it, and the lifecycle trail keeps
// the value a write replaced. The trail has no public reader (conversationEvents is an internal query, run by an operator);
// every public read of the row goes through sessionErrorFor.
const SESSION_ERROR_STORED = /^conversation_events\.changes\.session_error(\.|=|$)/;

const DRAWER_STORED = [SESSION_ERROR_STORED, /^daemon_commands\.args=/, /^devices\.cc_login_flow\.email=/, /^conversations\.cc_account=/, /^sync_actions\.patch\.cc_account=/, /^sync_actions\.patch\.cc_account_model_pin\./, SESSION_OWNER_ONLY];

test("no public mutation stores her address as a name or hands it to a teammate, when her name was her address", async () => {
  const sw = await sweepWorld({ viaSetting: true });
  const r = await sweepMutations(sw);
  const stored = (await storedMarkers(sw)).filter((s) => ![...OWN_ADDRESS_STORED, ...DRAWER_STORED].some((rx) => rx.test(s)));
  expect(stored).toEqual([]);
  expect([...r.leaks].map(([k, v]) => `${k} -> ${v}`)).toEqual([]);
});

test("no public mutation stores her address or hands it to a teammate", async () => {
  const sw = await sweepWorld();
  const r = await sweepMutations(sw);
  report("mutations", r);
  console.log(`sweep mutations left out by name: ${MUTATIONS_LEFT_OUT}`);
  expect(r.functions).toBeGreaterThanOrEqual(1000);
  expect(r.answered).toBeGreaterThanOrEqual(1750);
  const stored = (await storedMarkers(sw)).filter((s) => ![...OWN_ADDRESS_STORED, ...DRAWER_STORED].some((rx) => rx.test(s)));
  const kinds = [...new Set(stored.map((s) => s.replace(/=[\s\S]*$/, "").replace(/\.\d+(?=\.|$)/g, ".*")))].sort();
  expect(kinds.filter((k) => !KNOWN_STORED.includes(k))).toEqual([]);
  expect(KNOWN_STORED.filter((k) => !kinds.includes(k))).toEqual([]);
  expect([...r.leaks].map(([k, v]) => `${k} -> ${v}`)).toEqual([]);
});

// Which module a call reaches first changes what the world holds when the next one runs. The tests above walk the modules in
// sorted order, and these walk them backwards and in two shuffled ones, so a name built from her address that only
// some worlds store is found whatever order the file system hands the modules in.
for (const order of ["desc", 3, 4] as const) {
  test(`no public mutation stores her address or hands it to a teammate, with the modules walked in order ${order}`, async () => {
    const sw = await sweepWorld({ order });
    const r = await sweepMutations(sw);
    expect(r.answered).toBeGreaterThanOrEqual(1750);
    const stored = (await storedMarkers(sw)).filter((s) => ![...OWN_ADDRESS_STORED, ...DRAWER_STORED].some((rx) => rx.test(s)));
    expect(stored).toEqual([]);
    expect([...r.leaks].map(([k, v]) => `${k} -> ${v}`)).toEqual([]);
  });
}

test("a query the sweep cannot reach leaks exactly while the list says so", async () => {
  const { hideWorld, MIA } = await import("./hideEmail.testkit");
  const { api } = await import("./_generated/api");
  const w = await hideWorld(true);
  await w.t.run((c: any) => c.db.insert("mcp_calls", { workspace: `team:${w.team}`, team_id: w.team, server_name: "docs", tool: "search", user_id: w.mia, via: "agent", ms: 0, bytes: 0, arg_bytes: 0, created_at: Date.now(), status: "ok" } as any));
  const log: any = await w.as(w.ada).query(api.mcpGateway.calls, { name: "docs", team_id: w.team } as any);
  expect(JSON.stringify(log).includes(MIA)).toBe(KNOWN_LEAKS_BY_HAND.includes("mcpGateway:calls"));
});
