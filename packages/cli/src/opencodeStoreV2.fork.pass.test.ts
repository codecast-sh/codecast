// A fork's copied history, and what an upgrade of the store does to it. Convex already holds the copy under the parent's
// uuids (advanceForkCopy), OpenCode mints new ids for the same messages in the fork, and the daemon's synced count is
// seeded past them (seedOpencodeForkSyncBaseline), so only what the person adds after the fork is sent. An upgrade
// that reshapes the list must not make the copy go out again under the fork's own ids.
import { expect, test } from "bun:test";
import { seedOpencodeForkSyncBaseline } from "./daemon.js";
import { opencodePassHarness } from "./test-helpers/opencodePass.js";
import { addV1Message, addV2Text, createV1Store, createV2Store, importV1Session, type TextMessage } from "./test-helpers/opencodeV2Store.js";

const { server, pass, openStore, nextId } = opencodePassHarness("oc-v2-fork-");

const copied = (stem: string, extra: Partial<Record<string, boolean>> = {}): TextMessage[] => ([
  { id: `${stem}_1`, role: "user", text: "first prompt", at: 1000 },
  { id: `${stem}_2`, role: "assistant", text: "first answer", at: 1100 },
  { id: `${stem}_3`, role: "user", text: "injected note", at: 1200, synthetic: true },
  { id: `${stem}_4`, role: "user", text: "second prompt", at: 1300 },
  { id: `${stem}_5`, role: "assistant", text: "second answer", at: 1400 },
] as TextMessage[]).filter((m) => !m.synthetic || extra.synthetic);

async function forkedStore(stem: string, history: TextMessage[]) {
  const id = nextId("fork");
  const db = openStore();
  createV1Store(db);
  db.query("INSERT INTO session (id, directory, title, time_created, time_updated) VALUES (?, '/repo', 'fork', 1000, 1400)").run(id);
  for (const m of history) addV1Message(db, { ...m, session: id });
  // The fork's conversation exists already, with the copied history in it, and the watcher is baselined past it.
  const s = server();
  const cache: Record<string, string> = { [id]: "conv-fork" };
  expect(seedOpencodeForkSyncBaseline(id)).toBe(history.length + 1);
  return { id, db, s, cache, stem };
}

for (const [name, history] of [
  ["a list the import keeps whole", copied("f")],
  ["a list the import shortens", copied("g", { synthetic: true })],
] as const) {
  test(`${name}: an upgrade with the daemon alive sends the new messages and none of the copy`, async () => {
    const { id, db, s, cache, stem } = await forkedStore(history[0].id.split("_")[0], history);
    // The person goes on in the fork, then the store is upgraded, then they go on in the 2.x session.
    const before: TextMessage[] = [
      { id: `${stem}_6`, role: "user", text: "a prompt in the fork", at: 2000 },
      { id: `${stem}_7`, role: "assistant", text: "an answer in the fork", at: 2100 },
    ];
    for (const m of before) addV1Message(db, { ...m, session: id });
    await pass(id, s.syncService, cache);
    expect(s.batches.flat()).toEqual(before.map((m) => m.id));

    createV2Store(db);
    const next = importV1Session(db, { id, directory: "/repo", title: "fork" }, [...history, ...before]);
    const after: TextMessage[] = [
      { id: `${stem}_8`, role: "user", text: "a prompt after the upgrade", at: 3000 },
      { id: `${stem}_9`, role: "assistant", text: "an answer after the upgrade", at: 3100 },
    ];
    after.forEach((m, i) => addV2Text(db, id, m, next + i));
    db.close();

    s.batches.length = 0;
    await pass(id, s.syncService, cache);
    // The last message already sent goes again, as in any pass, then what is new. No copied history, nothing twice.
    expect(s.batches.flat()).toEqual([`${stem}_7`, `${stem}_8`, `${stem}_9`]);
  });

  test(`${name}: an upgrade before the fork's first pass skips the copy too, and loses no prompt`, async () => {
    const { id, db, s, cache, stem } = await forkedStore(history[0].id.split("_")[0] + "x", history);
    createV2Store(db);
    const next = importV1Session(db, { id, directory: "/repo", title: "fork" }, history);
    const added: TextMessage[] = [
      { id: `${stem}_6`, role: "user", text: "a prompt after the upgrade", at: 3000 },
      { id: `${stem}_7`, role: "assistant", text: "an answer after the upgrade", at: 3100 },
    ];
    added.forEach((m, i) => addV2Text(db, id, m, next + i));
    db.close();
    await pass(id, s.syncService, cache);
    expect(s.batches.flat()).toEqual(added.map((m) => m.id));
  });
}
