import { expect, test } from "bun:test";
import { CLIENT_SYNC_REGISTRY } from "../clientSyncRegistry";
import { applySyncTable } from "../syncProtocol";

// Telling the session that a card's time passed writes only inside `until`: no other field of the row moves. An open
// screen must still learn of it.
const opts = (CLIENT_SYNC_REGISTRY.sessionDecisions as any).sync;
const row = (told?: object) => ({ _id: "d1", status: "pending", question: "Which room?", updated_at: 1, until: { at: 5, then: "The booking lapses.", ...(told ? { told } : {}) } }) as any;

test("a push that only says who was told reaches the cached row", () => {
  const { table } = applySyncTable("sessionDecisions", [row({ to: "asker", at: 6 })], {}, { d1: row() }, opts);
  expect((table.d1 as any).until.told.to).toBe("asker");
});

test("an unchanged push keeps the row's identity", () => {
  const prev = { d1: row() };
  expect(applySyncTable("sessionDecisions", [row()], {}, prev, opts).table.d1).toBe(prev.d1);
});

test("a time taken off leaves the cached row", () => {
  const { table } = applySyncTable("sessionDecisions", [{ ...row(), until: null }], {}, { d1: row() }, opts);
  expect((table.d1 as any).until).toBeNull();
});
