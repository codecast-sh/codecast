// The daemon's real sync pass (processOpencodeSession) over a store that is upgraded from OpenCode 1.x to 2.x while
// the daemon runs. Rows are hand-built from OpenCode's schema (see test-helpers/opencodeV2Store.ts), not recorded.
import { expect, test } from "bun:test";
import { opencodePassHarness } from "./test-helpers/opencodePass.js";
import { addV1Message, addV2Text, createV1Store, createV2Store, importV1Session, type TextMessage } from "./test-helpers/opencodeV2Store.js";

const { server, pass, openStore, nextId } = opencodePassHarness("oc-v2-pass-");

test("an upgrade that drops messages from the list does not make the next prompt go missing", async () => {
  const id = nextId("up");
  const db = openStore();
  createV1Store(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/repo', 't', 1000, 1700)").run(id);
  // 1.x list: seven messages. Two of the user messages hold only synthetic text, which the 2.x import moves to
  // `synthetic` messages the transcript does not show.
  const old: TextMessage[] = [
    { id: "msg_1", role: "user", text: "first prompt", at: 1000 },
    { id: "msg_2", role: "assistant", text: "first answer", at: 1100 },
    { id: "msg_3", role: "user", text: "injected note", at: 1200, synthetic: true },
    { id: "msg_4", role: "assistant", text: "second answer", at: 1300 },
    { id: "msg_5", role: "user", text: "another note", at: 1400, synthetic: true },
    { id: "msg_6", role: "assistant", text: "third answer", at: 1500 },
    { id: "msg_7", role: "user", text: "last prompt before the upgrade", at: 1600 },
  ];
  for (const m of old) addV1Message(db, { ...m, session: id });
  const s = server();
  const cache: Record<string, string> = {};
  await pass(id, s.syncService, cache);
  expect(s.batches.flat()).toEqual(old.map((m) => m.id));

  // The upgrade: OpenCode 2.x imports the session (ids and times kept, synthetic-only messages become another type),
  // nothing wakes the daemon, and the person goes on in the 2.x session.
  createV2Store(db);
  const next = importV1Session(db, { id, directory: "/repo", title: "t" }, old);
  addV2Text(db, id, { id: "msg_8", role: "user", text: "prompt after the upgrade", at: 2000 }, next);
  addV2Text(db, id, { id: "msg_9", role: "assistant", text: "answer after the upgrade", at: 2100 }, next + 1);
  db.close();

  s.batches.length = 0;
  await pass(id, s.syncService, cache);
  // The last message already sent goes again, as in any pass (its body may have grown), then what is new. None of
  // the messages before it, and nothing twice.
  expect(s.batches.flat()).toEqual(["msg_7", "msg_8", "msg_9"]);
});
