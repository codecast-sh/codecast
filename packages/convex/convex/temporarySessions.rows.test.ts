// A Delete now names the count, the revision and the server's signature of the newest page. One message dated ahead by a machine with a
// fast clock used to leave the tail holding only that message, so a row that came or went behind it was seen only through the count and the
// revision. The signature now signs every page row's id and place, so each path below, which removes rows beside new rows and ends at the
// same count, still changes the signature, and the old press is refused.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { HOUR, convOf, phase, pressNow, seen, setup, temporary, type World } from "./temporarySessions.testkit";

const BANNER = "API Error: 529 Overloaded";
const add = (w: World, conv: any, messages: any[]) => w.as(w.me).mutation(api.messages.addMessages, { conversation_id: conv, messages } as any);
const addOne = (w: World, conv: any, m: Record<string, unknown>) => w.as(w.me).mutation(api.messages.addMessage, { conversation_id: conv, ...m } as any);
const drop = (w: World, conv: any, uuids: string[]) => w.as(w.me).mutation(api.messages.deleteMessagesByUuid, { conversation_id: conv, message_uuids: uuids } as any);
const press = (w: World, conv: any, p: unknown) => w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv, press: p as any });

/** One message dated `ahead` of the rest, then two overloaded errors: the tail holds the first only, the count is 3. */
async function scene(ahead: number) {
  const w = await setup();
  const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
  const t = Date.now();
  await add(w, conv, [{ message_uuid: "fast", role: "assistant", content: "from the machine with the fast clock", timestamp: t + ahead }]);
  await add(w, conv, [{ message_uuid: "b1", role: "assistant", content: BANNER, timestamp: t }, { message_uuid: "b2", role: "assistant", content: BANNER, timestamp: t + 1 }]);
  expect(await seen(w, conv)).toMatchObject({ messages: 3, transcript: 0 });
  // Delete now pressed on a laptop that is then offline: this is what it signed.
  return { w, conv, t, offline: await pressNow(w, conv, {}, "laptop") };
}
const refused = async (w: World, conv: any, offline: unknown) => {
  expect(await press(w, conv, offline)).toMatchObject({ status: "revived" });
  expect(await phase(w.t, conv)).toBe("active");
  expect((await convOf(w.t, conv))?.temporary_expired_at).toBeUndefined();
};
/** What the same window presses once it has read the session again: it applies. */
const appliesAfterReread = async (w: World, conv: any) => {
  expect(await press(w, conv, await pressNow(w, conv, {}, "laptop"))).toMatchObject({ status: "expired" });
  expect((await convOf(w.t, conv))?.temporary_expired_at).toBeDefined();
};

for (const [name, ahead] of [["10 minutes", 10 * 60_000], ["3 hours", 3 * HOUR]] as const) describe(`a session with one message dated ${name} ahead and two overloaded errors, Delete now pressed offline`, () => {
  test("the batch path: a real question and answer retract the errors, the count stays at 3 and the old Delete now is refused", async () => {
    const { w, conv, t, offline } = await scene(ahead);
    await add(w, conv, [{ message_uuid: "q", role: "user", content: "and now?", timestamp: t + 10 }, { message_uuid: "a", role: "assistant", content: "done", timestamp: t + 11 }]);
    const now = await seen(w, conv);
    expect(now.messages).toBe(3);
    expect(now.tail).not.toBe(offline.tail);
    await refused(w, conv, offline);
    await appliesAfterReread(w, conv);
  });

  test("the single message path: each message is its own write, the first retracts the errors", async () => {
    const { w, conv, t, offline } = await scene(ahead);
    await addOne(w, conv, { message_uuid: "q", role: "user", content: "and now?", timestamp: t + 10 });
    await addOne(w, conv, { message_uuid: "a", role: "assistant", content: "done", timestamp: t + 11 });
    const now = await seen(w, conv);
    expect(now.messages).toBe(3);
    expect(now.tail).not.toBe(offline.tail);
    await refused(w, conv, offline);
    await appliesAfterReread(w, conv);
  });

  test("deleteMessagesByUuid: two rows removed by uuid, two added, the count is back at 3", async () => {
    const { w, conv, t, offline } = await scene(ahead);
    expect(await drop(w, conv, ["b1", "b2"])).toEqual({ deleted: 2 });
    await add(w, conv, [{ message_uuid: "q", role: "user", content: "and now?", timestamp: t + 10 }, { message_uuid: "a", role: "assistant", content: "done", timestamp: t + 11 }]);
    const now = await seen(w, conv);
    expect(now.messages).toBe(3);
    expect(now.tail).not.toBe(offline.tail);
    await refused(w, conv, offline);
    await appliesAfterReread(w, conv);
  });
});

describe("what a raised revision costs", () => {
  const revision = async (w: World, conv: any) => (await convOf(w.t, conv))?.transcript_revision ?? 0;

  test("a write that removes nothing raises nothing: new messages, a streamed row growing, a delete of a uuid that is not there", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    const t = Date.now();
    await add(w, conv, [{ message_uuid: "a", role: "assistant", content: "one", timestamp: t }]);
    await add(w, conv, [{ message_uuid: "a", role: "assistant", content: "one and more", timestamp: t }]);
    await addOne(w, conv, { message_uuid: "b", role: "user", content: "two", timestamp: t + 1 });
    expect(await drop(w, conv, ["nothing"])).toEqual({ deleted: 0 });
    expect(await revision(w, conv)).toBe(0);
  });

  test("several rows removed by one write raise the revision once, and a Delete now from a window that read after it applies", async () => {
    const { w, conv, t } = await scene(10 * 60_000);
    await add(w, conv, [{ message_uuid: "a", role: "assistant", content: "done", timestamp: t + 11 }]);
    expect(await revision(w, conv)).toBe(1);
    await appliesAfterReread(w, conv);
  });

  test("an errors-only batch retracts nothing and raises nothing", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    await add(w, conv, [{ message_uuid: "b1", role: "assistant", content: BANNER, timestamp: Date.now() }]);
    await add(w, conv, [{ message_uuid: "b2", role: "assistant", content: BANNER, timestamp: Date.now() + 1 }]);
    expect(await revision(w, conv)).toBe(0);
  });
});
