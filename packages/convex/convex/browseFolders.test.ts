// The new-session picker listing the folders of another of the viewer's machines. A folder list never reaches the
// server otherwise and daemon_commands rows are never deleted, so the row is blanked a minute after it was asked.
import { describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { presentToken } from "@platform/auth/convex";
import { BROWSE_ROW_TTL_MS } from "@codecast/shared/contracts/browseFolders";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";

setDefaultTimeout(120_000);
const PATH = "/home/ann/clients/private-name";
const ANSWER = JSON.stringify({ home: "/home/ann", path: PATH, exists: true, dirs: [{ name: "secret-project", path: `${PATH}/secret-project`, repo: true }] });

async function world() {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const ids = await t.run(async (ctx) => {
    const ann = await ctx.db.insert("users", { name: "Ann", email: "ann@x.dev" } as any);
    const bo = await ctx.db.insert("users", { name: "Bo", email: "bo@x.dev" } as any);
    for (const [user, device_id, last_seen] of [[ann, "here", now], [ann, "there", now - 1_000], [ann, "asleep", now - 60 * 60_000], [bo, "bos-mac", now]] as const) {
      await ctx.db.insert("devices", { user_id: user, device_id, last_seen, label: device_id } as any);
    }
    await ctx.db.insert("api_tokens", { user_id: ann, token_hash: await hashToken("there-secret"), name: "there", created_at: 1, last_used_at: 1, device_id: "there" } as any);
    return { ann, bo };
  });
  const as = (user: Id<"users">) => t.withIdentity({ subject: `${user}|session` });
  const rows = () => t.run(async (ctx) => ctx.db.query("daemon_commands").collect());
  const report = (id: Id<"daemon_commands">, over: { result?: string; error?: string }) => t.mutation(api.users.reportCommandResult, { api_token: presentToken("there-secret", "there"), command_id: id, ...over });
  return { t, as, rows, report, ...ids };
}
const ask = (w: Awaited<ReturnType<typeof world>>, over: object = {}) => w.as(w.ann).mutation(api.users.requestBrowseFolders, { device_id: "there", op: "dirs", folder: PATH, ...over } as any);

describe("asking for a machine's folders", () => {
  test("a live machine of the viewer's own takes the command, targeted at it", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    const [row] = await w.rows();
    expect(row).toMatchObject({ _id: command_id, user_id: w.ann, command: "browse_folders", target_device_id: "there" });
    expect(JSON.parse(row.args!)).toEqual({ op: "dirs", folder: PATH });
    // Staff see that a request waits, not what it asks for.
    const staff = await w.t.run((ctx) => ctx.db.insert("users", { name: "Op", email: "op@x.dev", staff: true } as any));
    const [seen] = await w.as(staff).query(api.users.getPendingCommands, { user_id: w.ann });
    expect(seen).toMatchObject({ _id: command_id, command: "browse_folders" });
    expect(seen.args).toBeUndefined();
    expect(JSON.parse((await ask(w, { op: "find", folder: undefined, q: "alp" }).then(async () => (await w.rows())[1])).args!)).toEqual({ op: "find", q: "alp" });
  });
  test("another person's machine is refused and nothing is queued", async () => {
    const w = await world();
    await expect(ask(w, { device_id: "bos-mac" })).rejects.toThrow(/not yours/);
    await expect(w.as(w.bo).mutation(api.users.requestBrowseFolders, { device_id: "there", op: "dirs", folder: PATH })).rejects.toThrow(/not yours/);
    expect(await w.rows()).toEqual([]);
  });
  test("a machine that is not live is refused", async () => {
    const w = await world();
    await expect(ask(w, { device_id: "asleep" })).rejects.toThrow(/offline/);
    await expect(ask(w, { device_id: "nowhere" })).rejects.toThrow(/not yours/);
    expect(await w.rows()).toEqual([]);
  });
  test("a person who is not signed in is refused", async () => {
    const w = await world();
    await expect(w.t.mutation(api.users.requestBrowseFolders, { device_id: "there", op: "dirs", folder: PATH })).rejects.toThrow();
    expect(await w.rows()).toEqual([]);
  });
  test("only the two shapes are taken", async () => {
    const w = await world();
    for (const over of [{ folder: undefined }, { folder: "" }, { op: "find", folder: PATH, q: "x" }, { op: "find", folder: undefined }, { folder: `/${"a".repeat(2000)}` }, { q: "x" }]) {
      await expect(ask(w, over)).rejects.toThrow(/not a folder request/);
    }
    expect(await w.rows()).toEqual([]);
  });
  test("a machine with many requests waiting takes no more", async () => {
    const w = await world();
    for (let i = 0; i < 8; i++) await ask(w);
    await expect(ask(w)).rejects.toThrow(/Too many/);
    expect(await w.rows()).toHaveLength(8);
  });
});

describe("the answer", () => {
  test("the viewer reads it with the command's result, and nobody else does", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    expect(await w.as(w.ann).query(api.users.getCommandResult, { command_id })).toMatchObject({ claimed_at: null });
    expect((await w.as(w.ann).query(api.users.getCommandResult, { command_id }))?.executed_at).toBeUndefined();
    await w.report(command_id, { result: ANSWER });
    expect((await w.as(w.ann).query(api.users.getCommandResult, { command_id }))?.result).toBe(ANSWER);
    expect(await w.as(w.bo).query(api.users.getCommandResult, { command_id })).toBeNull();
  });
  test("a machine that changes owner while a request waits neither takes it nor answers it", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.t.run(async (ctx) => {
      const device = await ctx.db.query("devices").filter((q) => q.eq(q.field("device_id"), "there")).first();
      await ctx.db.patch(device!._id, { user_id: w.bo });
      await ctx.db.insert("api_tokens", { user_id: w.bo, token_hash: await hashToken("bos-there"), name: "there", created_at: 1, last_used_at: 1, device_id: "there" } as any);
    });
    const api_token = presentToken("bos-there", "there");
    expect(JSON.stringify(await w.t.query(api.users.getMyPendingCommands, { api_token, device_id: "there" } as any))).not.toContain("browse_folders");
    expect(await w.t.mutation(api.users.reportCommandResult, { api_token, command_id, result: ANSWER })).toEqual({ error: "Command not found" });
    expect((await w.as(w.ann).query(api.users.getCommandResult, { command_id }))?.result).toBeUndefined();
    await expect(ask(w)).rejects.toThrow(/not yours/);
  });
  test("it is not in any feed of commands", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.report(command_id, { result: ANSWER });
    const feed = await w.as(w.ann).query(api.sessionCommands.results, { command_ids: [command_id] });
    expect(JSON.stringify(feed)).not.toContain("secret-project");
    expect(feed).toEqual([]);
    expect(await w.as(w.ann).query(api.sessionCommands.forConversation, { conversation_id: "x" })).toEqual([]);
  });
});

describe("a minute after it was asked", () => {
  test("the blanking is scheduled for the minute, whether or not anyone answers", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    const jobs = await w.t.run(async (ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const job = jobs.find((j: any) => JSON.stringify(j.args).includes(command_id));
    expect(job?.name).toContain("blankBrowseFolders");
    expect(Math.abs(job!.scheduledTime - (Date.now() + BROWSE_ROW_TTL_MS))).toBeLessThan(5_000);
  });
  test("an answered row loses its args and its answer and keeps nothing of the folders", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.report(command_id, { result: ANSWER });
    await w.t.mutation(internal.users.blankBrowseFolders, { command_id });
    const [row] = await w.rows();
    expect(row.args).toBeUndefined();
    expect(row.result).toBeUndefined();
    expect(row.error).toBeUndefined();
    expect(row.executed_at).toBeDefined();
    expect(JSON.stringify(row)).not.toMatch(/private-name|secret-project/);
  });
  test("an unanswered row loses its args and is closed, so no daemon takes it afterwards", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.t.mutation(internal.users.blankBrowseFolders, { command_id });
    const [row] = await w.rows();
    expect(row.args).toBeUndefined();
    expect(row.error).toBe("expired_ttl");
    expect(row.executed_at).toBeDefined();
    expect(JSON.stringify(row)).not.toContain("private-name");
  });
  test("a late answer is not stored", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.t.mutation(internal.users.blankBrowseFolders, { command_id });
    await expect(w.report(command_id, { result: ANSWER })).resolves.toEqual({ success: true });
    const [row] = await w.rows();
    expect(row.result).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain("secret-project");
  });
  test("an answer that comes after the minute but before the blanking ran is not stored either", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.t.run(async (ctx) => ctx.db.patch(command_id, { created_at: Date.now() - BROWSE_ROW_TTL_MS - 1 }));
    await w.report(command_id, { result: ANSWER });
    const [row] = await w.rows();
    expect(row.result).toBeUndefined();
    expect(row.args).toBeUndefined();
  });
  test("a second answer to a row already answered is not stored", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.report(command_id, { result: ANSWER });
    await w.report(command_id, { result: JSON.stringify({ home: "/", path: "/", exists: true, dirs: [{ name: "other", path: "/other", repo: false }] }) });
    const [row] = await w.rows();
    expect(row.result).toBeUndefined();
  });
  test("an answer larger than any daemon sends is not stored", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.report(command_id, { result: "x".repeat(300 * 1024) });
    const [row] = await w.rows();
    expect(row.result).toBeUndefined();
    expect(row.args).toBeUndefined();
  });
  test("an error from the daemon is shown to the viewer, and goes with the minute too", async () => {
    const w = await world();
    const { command_id } = await ask(w);
    await w.report(command_id, { error: "Unknown command: browse_folders" });
    expect((await w.as(w.ann).query(api.users.getCommandResult, { command_id }))?.error).toBe("Unknown command: browse_folders");
    await w.t.mutation(internal.users.blankBrowseFolders, { command_id });
    expect((await w.rows())[0].error).toBeUndefined();
  });
  test("the blanking leaves every other kind of command as it was", async () => {
    const w = await world();
    const other = await w.t.run(async (ctx) => ctx.db.insert("daemon_commands", { user_id: w.ann, command: "status", args: "{}", created_at: 1 } as any));
    await w.t.mutation(internal.users.blankBrowseFolders, { command_id: other });
    expect((await w.rows())[0]).toMatchObject({ args: "{}" });
    expect((await w.rows())[0].executed_at).toBeUndefined();
  });
  test("every other kind of command keeps the answer it is given, even a second one and a big one", async () => {
    const w = await world();
    const other = await w.t.run(async (ctx) => ctx.db.insert("daemon_commands", { user_id: w.ann, command: "config_read", args: "{}", created_at: 1 } as any));
    await w.report(other, { result: "x".repeat(300 * 1024) });
    expect((await w.rows())[0].result).toHaveLength(300 * 1024);
    await w.report(other, { result: "again" });
    expect((await w.rows())[0].result).toBe("again");
  });
  test("a row nobody blanked is closed without its args by a heartbeat once it is past the command TTL", async () => {
    const w = await world();
    const stale = (await ask(w)).command_id;
    await w.t.run(async (ctx) => { await ctx.db.insert("api_tokens", { user_id: w.ann, token_hash: await hashToken("beat-token"), name: "cli", created_at: 1, last_used_at: 1 } as any); });
    // Five minutes and more go by without the blanking running or the daemon taking the row.
    setSystemTime(new Date(Date.now() + DAEMON_COMMAND_TTL_MS + 10_000));
    try {
      await w.t.mutation(api.users.daemonHeartbeat, { api_token: "beat-token", version: "1.1.376", platform: "linux", pid: 1, device_id: "here" } as any);
    } finally { setSystemTime(); }
    const row = (await w.rows()).find((r) => r._id === stale)!;
    expect(row.args).toBeUndefined();
    expect(row.error).toBe("expired_ttl");
  });
});
