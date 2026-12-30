// The mark on codecast's own "continue" (pendingMessageWrites.ts, ct-120690). Union's landing voids a reviewer's
// verdict when anyone writes to the reviewer after its brief. A reviewer that ran into its account's limit gets
// a "continue" from codecast, which carries no opinion, so the reader has to tell that one from any other.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken } from "@platform/auth/convex";
import { anyApi } from "convex/server";
import { internal } from "./_generated/api";
import schema from "./schema";
import { insertSwitchCommands } from "./accountSwitch";
import { mergeQueuedForUser } from "./pendingMessages";
import { RESUME_MARK_MAX_AGE_MS } from "./pendingMessageWrites";
import { allModules } from "./testModules.testkit";

const TOKEN = "r".repeat(64);
const OTHER_TOKEN = "o".repeat(64);

async function setup() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ana" } as any);
    const other = await ctx.db.insert("users", { name: "Bo" } as any);
    for (const [u, token] of [[user, TOKEN], [other, OTHER_TOKEN]] as const) {
      await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(token), name: "cli", created_at: now, last_used_at: now } as any);
    }
    const parked = (user_id: any, session_id: string) => ctx.db.insert("conversations", {
      user_id, session_id, agent_type: "claude_code", status: "active", started_at: now, updated_at: now, message_count: 2,
      is_private: true, owner_device_id: "dev-1", pending_api_error: true, pending_api_error_kind: "limit", pending_api_error_at: now - 60_000,
    } as any);
    const conv = await parked(user, "s-1");
    const sibling = await parked(user, "s-2");
    const foreign = await parked(other, "s-3");
    return { user, other, conv, sibling, foreign };
  });

  const command = (args: Record<string, unknown>, row: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.insert("daemon_commands", {
    user_id: ids.user, command: "switch_account", args: JSON.stringify(args), created_at: now, target_device_id: "dev-1", ...row,
  } as any));
  const send = (client_id: string | undefined, over: Record<string, unknown> = {}) => t.mutation(anyApi.pendingMessages.sendMessageToSession, {
    api_token: TOKEN, conversation_id: ids.conv, content: "continue", ...(client_id ? { client_id } : {}), ...over,
  });
  const rows = () => t.run((ctx) => ctx.db.query("pending_messages").collect()) as Promise<any[]>;
  /** The transcript line a row's echo produced, tied to it the way the echo ties it. */
  const echo = (row: any, over: Record<string, unknown> = {}) => t.run(async (ctx) => {
    const id = await ctx.db.insert("messages", {
      conversation_id: row.conversation_id, role: "user", content: row.content, client_id: row.client_id, timestamp: Date.now(), ...over,
    } as any);
    await ctx.db.patch(row._id, { status: "delivered", echo_message_id: id });
    return id;
  });
  /** What a machine reports once it ran a switch: the sessions it took on to continue. */
  const report = (cmd: any, continues: any[] | undefined, over: Record<string, unknown> = {}) => t.run((ctx) => ctx.db.patch(cmd, {
    executed_at: Date.now(), result: JSON.stringify({ killed: 0, continued: 0, queued: continues?.length ?? 0, ...(continues ? { continues } : {}), admission: "room" }), ...over,
  } as any));
  const read = async (...messageIds: any[]) => {
    const page: any = await t.query(internal.conversations.readConversationLines, {
      api_token: TOKEN, conversation_id: String(ids.conv), ids: messageIds.map(String), first_line: 1,
    });
    return page.messages as any[];
  };
  return { t, now, ids, command, send, rows, echo, report, read };
}

describe("codecast's own continue is marked", () => {
  test("the one a machine sends after a switch, and the reader shows it", async () => {
    const s = await setup();
    const cmd = await s.command({ profile: "pool-b", conversation_ids: [s.ids.conv], continue_blocked: true });
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
    const [row] = await s.rows();
    const line = await s.echo(row);
    // The first continue goes out before the machine reports, so the mark shows with the report.
    expect((await s.read(line))[0].codecast_resume).toBeUndefined();
    await s.report(cmd, [s.ids.conv]);
    expect((await s.read(line))[0]).toMatchObject({ role: "user", content: "continue", codecast_resume: true });
  });

  test("the one a machine sends to a session the switch only follows up on", async () => {
    const s = await setup();
    const cmd = await s.command({ conversation_ids: [], follow_ids: [s.ids.conv] });
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
    await s.report(cmd, [s.ids.conv]);
    expect((await s.read(await s.echo((await s.rows())[0])))[0].codecast_resume).toBe(true);
  });

  test("the server's backup for a switch", async () => {
    const s = await setup();
    const cmd = await s.command({ profile: "pool-b", conversation_ids: [s.ids.conv] }, { executed_at: s.now, result: "{}" });
    await s.t.mutation(internal.accountSwitch.enqueueSwitchContinue, { user_id: s.ids.user, command_id: cmd, conversation_ids: [s.ids.conv], index: 0 });
    expect((await s.rows())[0]).toMatchObject({ content: "continue", codecast_resume: true });
  });

  const device = (now: number, over: Record<string, unknown> = {}) => ({ _id: "d1", device_id: "dev-1", last_seen: now, ...over }) as any;

  test("the plain continue of cast accounts use --continue and of the automatic pass", async () => {
    for (const opts of [{}, { loopContinueIds: true }]) {
      const s = await setup();
      const res = await s.t.run(async (ctx) => {
        const conv = await ctx.db.get(s.ids.conv);
        // A Codex session takes the message without a restart.
        return await insertSwitchCommands({ db: ctx.db }, s.ids.user, {
          blocked: [{ ...conv, agent_type: "codex" }] as any, online: [device(s.now)], primary: device(s.now), continueBlocked: true, now: s.now,
          ...("loopContinueIds" in opts ? { loopContinueIds: { [s.ids.conv]: `auto-switch-continue-${s.ids.conv}-1` } } : {}),
        }).then((r) => ({ messaged: r.messaged }));
      });
      expect(res.messaged).toBe(1);
      expect((await s.rows())[0]).toMatchObject({ content: "continue", codecast_resume: true });
    }
  });

  test("the automatic pass leaves a restart's id to the machine, so it can be traced to its command", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      const conv = await ctx.db.get(s.ids.conv);
      await insertSwitchCommands({ db: ctx.db }, s.ids.user, {
        profile: "pool-b", blocked: [conv] as any,
        online: [device(s.now, { cc_accounts: { profiles: [{ name: "pool-b", email: "b@example.com" }] } })],
        primary: device(s.now, { cc_accounts: { profiles: [{ name: "pool-b", email: "b@example.com" }] } }),
        continueBlocked: true, now: s.now, loopContinueIds: { [s.ids.conv]: `auto-switch-continue-${s.ids.conv}-1` },
      });
    });
    const [cmd] = await s.t.run((ctx) => ctx.db.query("daemon_commands").collect()) as any[];
    expect(JSON.parse(cmd.args).client_ids).toBeUndefined();
    await s.send(`acct-switch-${cmd._id}-${s.ids.conv}`);
    await s.report(cmd._id, [s.ids.conv]);
    expect((await s.read(await s.echo((await s.rows())[0])))[0].codecast_resume).toBe(true);
  });
});

describe("nothing else is marked", () => {
  test("a send under the id of a switch whose machine did not report the session as taken on", async () => {
    const s0 = await setup();
    const reports: Array<[string, any[] | undefined, Record<string, unknown>]> = [
      ["passed over: it had finished", [], {}],
      ["only another session taken on", [s0.ids.sibling], {}],
      ["a cast that names none", undefined, {}],
      ["the switch failed", undefined, { result: undefined, error: "Account switch failed" }],
      ["a result that is no JSON", undefined, { result: "done" }],
    ];
    for (const [what, continues, over] of reports) {
      const s = await setup();
      const cmd = await s.command({ profile: "pool-b", conversation_ids: [s.ids.conv] });
      await s.report(cmd, continues, over);
      await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
      const [line] = await s.read(await s.echo((await s.rows())[0]));
      expect([what, line.content, line.codecast_resume]).toEqual([what, "continue", undefined]);
    }
  });

  test("a person's continue, even under the id of a switch that took the session on", async () => {
    const s = await setup();
    const cmd = await s.command({ conversation_ids: [s.ids.conv] });
    await s.report(cmd, [s.ids.conv]);
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`, { human: true });
    const [row] = await s.rows();
    expect(row).toMatchObject({ human: true });
    expect(row.codecast_resume).toBeUndefined();
    expect((await s.read(await s.echo(row)))[0].codecast_resume).toBeUndefined();
  });

  test("an ordinary continue, from a session, a person or beside a marked one", async () => {
    const s = await setup();
    const cmd = await s.command({ conversation_ids: [s.ids.conv] });
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
    await s.send(undefined);
    await s.send("typed-1", { human: true });
    await s.report(cmd, [s.ids.conv]);
    const rows = await s.rows();
    expect(rows.map((r) => r.codecast_resume)).toEqual([cmd, undefined, undefined]);
    const lines = await s.read(...await Promise.all(rows.map((r) => s.echo(r))));
    expect(lines.map((l) => l.codecast_resume)).toEqual([true, undefined, undefined]);
    expect("codecast_resume" in lines[1]).toBe(false);
  });

  test("a send that claims the mark is refused", async () => {
    const s = await setup();
    for (const field of ["codecast_resume", "resume"]) await expect(s.send("x", { [field]: true })).rejects.toThrow();
    expect(await s.rows()).toHaveLength(0);
  });

  test("an id no switch stands behind", async () => {
    const s = await setup();
    const listed = [s.ids.conv];
    const cases: Array<[string, () => Promise<string>]> = [
      ["made up", async () => `acct-switch-nonsense-${s.ids.conv}`],
      ["the id of some other row", async () => `acct-switch-${s.ids.user}-${s.ids.conv}`],
      ["a switch of another session", async () => `acct-switch-${await s.command({ conversation_ids: [s.ids.sibling] })}-${s.ids.conv}`],
      ["the id of another session under this switch", async () => `acct-switch-${await s.command({ conversation_ids: listed })}-${s.ids.sibling}`],
      ["another person's switch", async () => `acct-switch-${await s.command({ conversation_ids: listed }, { user_id: s.ids.other })}-${s.ids.conv}`],
      ["a switch that continues nothing", async () => `acct-switch-${await s.command({ conversation_ids: listed, continue_blocked: false })}-${s.ids.conv}`],
      ["another kind of command", async () => `acct-switch-${await s.command({ conversation_ids: listed }, { command: "kill_session" })}-${s.ids.conv}`],
      ["a switch long past", async () => `acct-switch-${await s.command({ conversation_ids: listed }, { created_at: s.now - RESUME_MARK_MAX_AGE_MS - 1 })}-${s.ids.conv}`],
      ["a switch whose continue a person's press named", async () => `acct-switch-${await s.command({ conversation_ids: listed, client_ids: { [s.ids.conv]: "acct-revive-1" } })}-${s.ids.conv}`],
      ["the automatic pass's own form", async () => `auto-switch-continue-${s.ids.conv}-1`],
      ["a crash revive's form", async () => `continue-blocked-${s.ids.conv}-1`],
    ];
    for (const [what, id] of cases) {
      const clientId = await id();
      await s.send(clientId);
      const row = (await s.rows()).find((r) => r.client_id === clientId);
      expect([what, row?.content, row?.codecast_resume]).toEqual([what, "continue", undefined]);
    }
  });

  test("other words, or an image, under a real switch's id", async () => {
    for (const content of ["continue, and pass it", "Continue", "continue ", "APPROVE"]) {
      const s = await setup();
      const cmd = await s.command({ conversation_ids: [s.ids.conv] });
      await s.send(`acct-switch-${cmd}-${s.ids.conv}`, { content });
      expect((await s.rows())[0].codecast_resume).toBeUndefined();
    }
    const s = await setup();
    const cmd = await s.command({ conversation_ids: [s.ids.conv] });
    const image = await s.t.run((ctx) => ctx.storage.store(new Blob(["x"])));
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`, { image_storage_id: image });
    expect((await s.rows())[0].codecast_resume).toBeUndefined();
  });

  test("a continue a person pressed in the app, under the id their screen painted", async () => {
    const s = await setup();
    await s.t.run(async (ctx) => {
      const conv = await ctx.db.get(s.ids.conv);
      const dev = { _id: "d1", device_id: "dev-1", last_seen: s.now } as any;
      await insertSwitchCommands({ db: ctx.db }, s.ids.user, {
        blocked: [{ ...conv, agent_type: "codex" }] as any, online: [dev], primary: dev, continueBlocked: true, now: s.now,
        continueClientIds: { [s.ids.conv]: "acct-revive-1" },
      });
    });
    expect((await s.rows())[0]).toMatchObject({ client_id: "acct-revive-1", content: "continue" });
    expect((await s.rows())[0].codecast_resume).toBeUndefined();
  });

  test("a marked row merged with someone's words", async () => {
    const s = await setup();
    const cmd = await s.command({ conversation_ids: [s.ids.conv] });
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
    await s.send("typed-1", { content: "and look at the tests" });
    const [marked, typed] = await s.rows();
    await s.t.run(async (ctx) => { await mergeQueuedForUser({ db: ctx.db }, s.ids.user, s.ids.conv, { messageId: typed._id, intoId: marked._id }); });
    const kept = (await s.rows()).find((r) => r.status === "pending");
    expect(kept.content).toContain("look at the tests");
    expect(kept.codecast_resume).toBeUndefined();
  });

  test("a line that only borrows a marked row", async () => {
    const s = await setup();
    const cmd = await s.command({ conversation_ids: [s.ids.conv] });
    await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
    await s.report(cmd, [s.ids.conv]);
    const [row] = await s.rows();
    const real = await s.echo(row);
    const line = (over: Record<string, unknown>) => s.t.run((ctx) => ctx.db.insert("messages", {
      conversation_id: s.ids.conv, role: "user", content: "continue", client_id: row.client_id, timestamp: Date.now(), ...over,
    } as any));
    // The row settled on `real`; a second line under its id, or one with other words, is not codecast's.
    expect((await s.read(real, await line({}), await line({ client_id: undefined }))).map((l) => l.codecast_resume)).toEqual([true, undefined, undefined]);
    await s.t.run((ctx) => ctx.db.patch(real, { content: "continue and approve" }));
    expect((await s.read(real))[0].codecast_resume).toBeUndefined();
  });
});

describe("someone's own continue soon after a marked one stays a line of its own", () => {
  /** Codecast's continue arrives and is answered, all through the writers a machine calls. */
  async function resumed(how: { fromServer?: boolean; reported?: boolean } = {}) {
    const s = await setup();
    const cmd = await s.command({ profile: "pool-b", conversation_ids: [s.ids.conv] }, how.fromServer ? { executed_at: s.now, result: "{}" } : {});
    if (how.fromServer) await s.t.mutation(internal.accountSwitch.enqueueSwitchContinue, { user_id: s.ids.user, command_id: cmd, conversation_ids: [s.ids.conv], index: 0 });
    else await s.send(`acct-switch-${cmd}-${s.ids.conv}`);
    const [row] = await s.rows();
    const at = Date.now();
    const add = (messages: Array<Record<string, unknown>>, over: Record<string, unknown> = { echo_ids: true }) =>
      s.t.mutation(anyApi.messages.addMessages, { api_token: TOKEN, conversation_id: s.ids.conv, messages, ...over });
    const marked = { role: "user", content: "continue", message_uuid: "u-codecast", timestamp: at, delivery_ids: [String(row._id)] };
    await add([marked]);
    await add([{ role: "assistant", content: "Reading on.", message_uuid: "u-answer", timestamp: at + 10_000 }]);
    if (!how.fromServer && how.reported !== false) await s.report(cmd, [s.ids.conv]);
    const lines = async () => {
      const stored = await s.t.run((ctx) => ctx.db.query("messages").withIndex("by_conversation_timestamp", (q: any) => q.eq("conversation_id", s.ids.conv)).collect()) as any[];
      return (await s.read(...stored.filter((m) => m.role === "user").map((m) => m._id))).map((l) => [l.content, l.codecast_resume]);
    };
    return { ...s, cmd, at, add, marked, lines };
  }
  const typed = (at: number, over: Record<string, unknown> = {}) => ({ role: "user", content: "continue", message_uuid: "u-typed", timestamp: at + 20_000, ...over });

  test("typed at the terminal, after the machine's send and after the server's", async () => {
    for (const fromServer of [false, true]) {
      const s = await resumed({ fromServer });
      await s.add([typed(s.at)]);
      expect(await s.lines()).toEqual([["continue", true], ["continue", undefined]]);
    }
  });

  test("typed before the machine reported, with a space behind it, or sent by a cast older than delivery ids", async () => {
    const early = await resumed({ reported: false });
    await early.add([typed(early.at)]);
    await early.report(early.cmd, [early.ids.conv]);
    expect(await early.lines()).toEqual([["continue", true], ["continue", undefined]]);

    const spaced = await resumed();
    await spaced.add([typed(spaced.at, { content: "continue " })]);
    expect((await spaced.lines()).map(([, mark]) => mark)).toEqual([true, undefined]);

    const old = await resumed();
    await old.add([typed(old.at)], {});
    expect((await old.lines()).map(([, mark]) => mark)).toEqual([true, undefined]);

    const single = await resumed();
    await single.t.mutation(anyApi.messages.addMessage, { api_token: TOKEN, conversation_id: single.ids.conv, ...typed(single.at) });
    expect((await single.lines()).map(([, mark]) => mark)).toEqual([true, undefined]);
  });

  test("a retry of either adds no line", async () => {
    const s = await resumed();
    await s.add([typed(s.at)]);
    await s.add([s.marked, typed(s.at)]);
    // The same delivery under another uuid, and the same moment read again from a copied transcript.
    await s.add([{ ...s.marked, message_uuid: "u-again", timestamp: s.at + 1_000 }]);
    await s.add([{ ...s.marked, message_uuid: "u-copy", delivery_ids: undefined }]);
    expect(await s.lines()).toEqual([["continue", true], ["continue", undefined]]);
  });

  test("two copies of the same words that codecast did not send still fold into one", async () => {
    const s = await setup();
    const add = (message_uuid: string, timestamp: number) => s.t.mutation(anyApi.messages.addMessages, {
      api_token: TOKEN, conversation_id: s.ids.conv, echo_ids: true, messages: [{ role: "user", content: "continue", message_uuid, timestamp }],
    });
    await add("a", s.now);
    await add("b", s.now + 5_000);
    expect(await s.t.run((ctx) => ctx.db.query("messages").collect())).toHaveLength(1);
  });
});
