// A computer's report on the logins it sends to its person's machines, and the presses that wait on its row (loginReports.ts).
import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { api } from "./_generated/api";
import { performAnswerLeavingLogin } from "./loginReports";

setDefaultTimeout(30_000);

const leaving = (over: object = {}) => ({ login: "codex", since: 100, at: 200, machines: ["box-1"], ...over });
const report = (over: object = {}) => ({ leaving: [leaving()], refused: [{ login: "gh", machine: "box-1", on_record: "mac-2", at: 50 }], ...over });

async function setup() {
  const t = convexTest(schema, allModules);
  const users = await t.run(async (ctx) => {
    const out = [];
    for (const name of ["ann", "bob"]) {
      const user = await ctx.db.insert("users", { name });
      await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(`${name}-token`), name: "cli", created_at: 1, last_used_at: 1 });
      out.push(user);
    }
    return out;
  });
  const beat = async (body: object = {}, who = "ann") => {
    const res = await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: `${who}-token`, version: "9.9.9", platform: "darwin", pid: 1, device_id: "mac-1", ...body }),
    });
    expect(res.status).toBe(200);
    return await res.json();
  };
  const row = (who = "ann") => t.query(api.devices.listDevices, { api_token: `${who}-token` }).then((rows: any[]) => rows.find((d) => d.device_id === "mac-1"));
  const press = (says: any, since = 100, user = users[0]!) => t.run((ctx) => performAnswerLeavingLogin(ctx, user, "mac-1", "codex", since, says));
  return { t, beat, row, press, users };
}

test("the report rides the beat to its owner's row, and to nobody else's", async () => {
  const w = await setup();
  await w.beat();
  await w.beat({ login_report: report() });
  expect((await w.row()).login_report).toEqual(report());
  expect(await w.row("bob")).toBeUndefined();
  await w.beat({ login_report: { leaving: [], refused: [] } });
  expect((await w.row()).login_report).toBeUndefined();
});

test("a report this server cannot read never fails the beat, and one from a cloud machine is not kept", async () => {
  const w = await setup();
  await w.beat();
  await w.beat({ login_report: { leaving: [leaving({ account: "ann@example.com" })], refused: [] } });
  expect((await w.row()).login_report).toBeUndefined();
  await w.beat({ is_remote_device: true, login_report: report() });
  await w.beat({ is_remote_device: true, login_report: report() });
  expect((await w.row()).login_report).toBeUndefined();
});

test("a press waits for the computer, rides every reply, and goes once it is carried out", async () => {
  const w = await setup();
  await w.beat();
  await w.beat({ login_report: report() });
  await w.press("keep");
  await w.press("remove");
  expect((await w.row()).login_answers).toMatchObject([{ login: "codex", since: 100, says: "remove" }]);
  // Away for longer than a daemon command lives.
  await w.t.run(async (ctx) => { const d = (await ctx.db.query("devices").first())!; await ctx.db.patch(d._id, { last_seen: Date.now() - 86_400_000 }); });
  expect((await w.beat()).login_answers).toMatchObject([{ says: "remove" }]);
  expect((await w.beat()).login_answers).toHaveLength(1);
  await w.beat({ login_report: report({ leaving: [leaving({ removing: true })] }) });
  expect((await w.row()).login_answers).toBeUndefined();
});

test("a press ends with its login: back on the computer, or gone again later", async () => {
  const w = await setup();
  await w.beat();
  await w.beat({ login_report: report() });
  await w.press("keep");
  await w.beat({ login_report: report({ leaving: [leaving({ since: 150 })] }) });
  expect((await w.row()).login_answers).toBeUndefined();
  await expect(w.press("remove")).rejects.toThrow("back on the computer");
});

test("only the owner's press counts, and only the two answers", async () => {
  const w = await setup();
  await w.beat();
  await w.beat({ login_report: report() });
  await expect(w.press("remove", 100, w.users[1])).rejects.toThrow("Unknown device");
  await expect(w.press("later")).rejects.toThrow("unknown answer");
});
