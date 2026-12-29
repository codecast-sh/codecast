// A session used in 1.x and in 2.x by turns, through the daemon's real sync pass. What the person typed in either
// version has to reach the conversation once and in order, whether the daemon read in between or not, and whether it
// remembered what it had sent or had just started. Rows are hand-built (test-helpers/opencodeDual.ts), not recorded.
import { describe, expect, test } from "bun:test";
import { opencodeSyncedCountsForTests } from "./daemon.js";
import { opencodePassHarness } from "./test-helpers/opencodePass.js";
import { DualSession } from "./test-helpers/opencodeDual.js";
import { addV1Message, addV2Message, addV2Part } from "./test-helpers/opencodeV2Store.js";

const { server, pass, openStore, nextId } = opencodePassHarness("oc-v2-dual-");

function session(): { s: DualSession; sent: () => string[]; read: () => Promise<string[]>; restart: () => void; stored: Map<string, string> } {
  const s = new DualSession(openStore(), nextId("dual"));
  const srv = server();
  const cache: Record<string, string> = {};
  return {
    s,
    stored: srv.stored,
    sent: () => srv.batches.flat(),
    read: async () => { srv.batches.length = 0; await pass(s.id, srv.syncService, cache); return srv.batches.flat(); },
    restart: () => opencodeSyncedCountsForTests.clear(),
  };
}

describe("a session used in both versions", () => {
  test("1.x turns: upgrade, stop the daemon's reading, a prompt in 1.x and one in 2.x, then read: all four messages arrive", async () => {
    const { s, read } = session();
    s.typeIn1x();
    await read();
    s.upgrade();
    s.typeIn1x();
    s.typeIn2x();
    const sent = await read();
    expect(sent).toEqual([s.v1[1].id, ...s.expected().slice(2)]);
    expect(new Set(sent)).toEqual(new Set(s.expected().slice(1)));
  });

  test("2.x turns: the other order, nothing read in between", async () => {
    const { s, read } = session();
    s.typeIn1x();
    await read();
    s.upgrade();
    s.typeIn2x();
    s.typeIn1x();
    expect(await read()).toEqual(s.expected().slice(1));
  });

  test("no saved state on a session used 1.x, 2.x, 1.x, 2.x, 1.x: every turn arrives once, in order", async () => {
    const { s, read } = session();
    s.typeIn1x();
    s.upgrade();
    const made = [s.typeIn1x(), s.typeIn2x(), s.typeIn1x(), s.typeIn2x(), s.typeIn1x()].flat().map((m) => m.id);
    const sent = await read();
    expect(sent).toEqual([...s.v1.slice(0, 2).map((m) => m.id), ...made]);
    expect(await read()).toEqual([made[made.length - 1]]);
  });

  test("the daemon read after every turn of the same sequence: each message goes out once, and the boundary one again", async () => {
    const { s, read } = session();
    s.typeIn1x();
    const all: string[] = [...(await read())];
    s.upgrade();
    for (const turn of [() => s.typeIn1x(), () => s.typeIn2x(), () => s.typeIn1x(), () => s.typeIn2x(), () => s.typeIn1x()]) {
      const made = turn().map((m) => m.id);
      const sent = await read();
      expect(sent.slice(-made.length)).toEqual(made);
      expect(sent.slice(0, -made.length)).toHaveLength(1);
      all.push(...made);
    }
    expect(all).toEqual(s.expected());
  });

  test("a restart in the middle resends the session as before, and loses nothing", async () => {
    const { s, read, restart } = session();
    s.typeIn1x();
    s.upgrade();
    await read();
    s.typeIn1x();
    restart();
    s.typeIn2x();
    expect(await read()).toEqual(s.expected());
  });

  test("a reply still running in 1.x that finishes after the daemon read it goes out again with its end", async () => {
    const { s, read, stored } = session();
    s.typeIn1x();
    s.upgrade();
    const [prompt] = s.typeIn1x("user");
    const reply = s.make("assistant", "half an ans");
    addV1Message(s.db, { ...reply, session: s.id });
    s.db.query("UPDATE message SET data = ? WHERE id = ?").run(JSON.stringify({ role: "assistant", time: { created: reply.at } }), reply.id);
    await read();
    expect(stored.get(reply.id)).toBe("half an ans");
    s.db.query("UPDATE part SET data = ? WHERE message_id = ?").run(JSON.stringify({ type: "text", text: "half an answer, done" }), reply.id);
    expect(await read()).toEqual([reply.id]);
    expect(stored.get(reply.id)).toBe("half an answer, done");
    expect(stored.get(prompt.id)).toBe(prompt.text);
  });

  test("a reply running in 2.x that finishes after the daemon read it goes out again with its end", async () => {
    const { s, read, stored } = session();
    s.typeIn1x();
    s.upgrade();
    s.typeIn2x("user");
    const id = "msg_run2";
    const at = s.make("assistant").at + 5;
    addV2Message(s.db, { id, session: s.id, type: "assistant", seq: 20, created: at, data: { agent: "build", model: { id: "m", providerID: "p" }, content: [], time: { created: at } } });
    addV2Part(s.db, { message: id, session: s.id, ordinal: 0, updated: at, data: { type: "text", text: "half an ans" } });
    await read();
    expect(stored.get(id)).toBe("half an ans");
    s.db.query("UPDATE session_part SET data = ? WHERE message_id = ?").run(JSON.stringify({ type: "text", text: "half an answer, done" }), id);
    expect(await read()).toEqual([id]);
    expect(stored.get(id)).toBe("half an answer, done");
  });
});
