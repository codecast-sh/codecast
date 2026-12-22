// A session continued in 1.x after the 2.x import, and then back in 2.x, through the daemon's real sync pass. Messages
// the person typed in 1.x are synced from the 1.x copy. When they return to 2.x the 2.x list lacks them, and they must
// stay in the conversation (never deleted) without going out again. Rows are hand-built, not recorded.
import { expect, test } from "bun:test";
import { opencodePassHarness } from "./test-helpers/opencodePass.js";
import { addV1Message, addV2Text, createV1Store, createV2Store, importV1Session, type TextMessage } from "./test-helpers/opencodeV2Store.js";

const { server, pass, openStore, nextId } = opencodePassHarness("oc-v2-flip-");

const msg = (id: string, role: "user" | "assistant", at: number): TextMessage => ({ id, role, text: `text of ${id}`, at });

test("1.x, upgrade, back in 1.x, back in 2.x: each message goes out once and none is dropped", async () => {
  const id = nextId("flip");
  const db = openStore();
  createV1Store(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/repo', 't', 1000, 1100)").run(id);
  const first = [msg("msg_a", "user", 1000), msg("msg_b", "assistant", 1100)];
  for (const m of first) addV1Message(db, { ...m, session: id });
  const s = server();
  const cache: Record<string, string> = {};
  const sent = async () => { const batch = s.batches.flat(); s.batches.length = 0; return batch; };
  await pass(id, s.syncService, cache);
  expect(await sent()).toEqual(["msg_a", "msg_b"]);

  // The upgrade imports the session. Untouched, it reads the same from 2.x: only the last message goes again.
  createV2Store(db);
  const next = importV1Session(db, { id, directory: "/repo", title: "t" }, first);
  await pass(id, s.syncService, cache);
  expect(await sent()).toEqual(["msg_b"]);

  // The person goes back to 1.x and types there: the 1.x copy is the newer one.
  const in1x = [msg("msg_c", "user", 2000), msg("msg_d", "assistant", 2100)];
  for (const m of in1x) addV1Message(db, { ...m, session: id });
  await pass(id, s.syncService, cache);
  expect(await sent()).toEqual(["msg_b", "msg_c", "msg_d"]);

  // Then to 2.x again. Its list lacks msg_c and msg_d, which stay where they were synced. Only the new ones go out.
  const in2x = [msg("msg_e", "user", 3000), msg("msg_f", "assistant", 3100)];
  in2x.forEach((m, i) => addV2Text(db, id, m, next + i));
  await pass(id, s.syncService, cache);
  expect(await sent()).toEqual(["msg_b", "msg_e", "msg_f"]);

  // A pass with nothing new sends the last message again and nothing else.
  await pass(id, s.syncService, cache);
  expect(await sent()).toEqual(["msg_f"]);
  db.close();
});
