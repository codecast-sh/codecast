// `cast decide` starts a card's readers and names them a moment later (spawn.ts `card_reader`): one that nothing named,
// because whoever started it ended in between, is stopped. One a card has named goes on.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { READERS_NAMED_MS } from "./lib/cardReaders";
import { TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(120_000);

test("a card's reader is stopped when no card names it in time, and no other worker is", async () => {
  const w = await world();
  const asker = await w.conv("asker01", { message_count: 3, project_path: "/repo", git_root: "/repo" });
  const spawn = async (extra: Record<string, unknown> = {}) => (await w.t.mutation((api as any).spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", prompt: "read it", parent_session: String(asker), ...extra })).conversation_id;
  const [unnamed, named] = [await spawn({ card_reader: true }), await spawn({ card_reader: true })];
  await spawn();
  await w.t.run((ctx) => ctx.db.insert("session_decisions", { user_id: w.user, conversation_id: asker, short_id: "sd-1", question: "Ship?", options: [{ label: "Ship" }], blocking: true, status: "checking", check_version: 1, readers: [{ angle: "cold", conversation_id: named }], created_at: Date.now() } as any));

  const due = (await w.t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).filter((f: any) => f.name.includes("stopReader"));
  expect(due.map((f: any) => f.args[0])).toEqual([{ conversation_id: unnamed, unless_named: true }, { conversation_id: named, unless_named: true }]);
  for (const f of due) {
    expect(f.scheduledTime - f._creationTime).toBeGreaterThan(READERS_NAMED_MS - 5_000);
    await w.t.mutation(internal.cardRescue.stopReader, (f as any).args[0]);
  }
  expect((await w.row(unnamed)).inbox_killed_at).toBeGreaterThan(0);
  expect((await w.row(named)).inbox_killed_at).toBeUndefined();
});
