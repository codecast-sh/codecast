// A Delete now is a moment. The Convex client does not fail a write when the connection drops: it sends it again on reconnect, so a
// press can reach the server hours after the dialog. The press names when it was made in the server's own time (readForPress gives
// the window a clock reading, the window adds what passed since), and the server refuses one older than PRESS_MAX_AGE_MS.
// Run: cd packages/convex && bun test convex/temporarySessions.stale.test.ts
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { PRESS_MAX_AGE_MS } from "./lib/temporaryPress";
import { convOf, phase, pressNow, rowOf, setup, temporary, type World } from "./temporarySessions.testkit";

const send = (w: World, conv: unknown, press: unknown) => w.as(w.me).mutation(api.sessionDelete.deleteTemporaryNow, { conversation_id: conv as any, press: press as any });
const read = (w: World, conv: unknown, nonce?: string) => w.as(w.me).query(api.sessionDelete.readForPress, { conversation_id: String(conv), ...(nonce ? { nonce } : {}) }) as Promise<any>;

describe("a Delete now that arrives late deletes nothing", () => {
  test("the read carries the server's clock, and a nonce does not change what it says", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    const before = Date.now();
    const [a, b] = [await read(w, conv), await read(w, conv, "n1")];
    expect(a.server_now).toBeGreaterThanOrEqual(before);
    expect(a.server_now).toBeLessThanOrEqual(Date.now());
    expect({ ...a, server_now: 0 }).toEqual({ ...b, server_now: 0 });
  });

  test("a press made just now applies, and one made PRESS_MAX_AGE_MS ago still does", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    expect(await send(w, conv, await pressNow(w, conv, { at: Date.now() - PRESS_MAX_AGE_MS + 2_000 }))).toMatchObject({ status: "expired" });
  });

  test("a press made 10 minutes ago is refused with a final status, and the session, its row and its phase are untouched", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    const rowBefore = await rowOf(w.t, conv);
    const convBefore = await convOf(w.t, conv);
    const answer = await send(w, conv, await pressNow(w, conv, { at: Date.now() - 10 * 60_000 }));
    expect(answer).toMatchObject({ status: "stale" });
    expect(await phase(w.t, conv)).toBe("active");
    expect(await rowOf(w.t, conv)).toEqual(rowBefore);
    expect(await convOf(w.t, conv)).toEqual(convBefore);
  });

  test("a press that names no time (an older build, or a press the window never stamped) is refused the same way", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    const press: any = await pressNow(w, conv);
    delete press.at;
    expect(await send(w, conv, press)).toMatchObject({ status: "stale" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a press from the future (two server machines a little apart) is not refused for it", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    expect(await send(w, conv, await pressNow(w, conv, { at: Date.now() + 5_000 }))).toMatchObject({ status: "expired" });
  });

  test("a press far in the future (the machine's clock jumped between the dialog and the press) is refused: its age cannot be told", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    expect(await send(w, conv, await pressNow(w, conv, { at: Date.now() + 3_600_000 }))).toMatchObject({ status: "stale" });
    expect(await phase(w.t, conv)).toBe("active");
  });

  test("a press this row already applied, sent again late, is the replay it always was and not a refusal", async () => {
    const w = await setup();
    const conv = await temporary(w, 10 * 60_000, { message_count: 0 });
    const press: any = await pressNow(w, conv);
    expect(await send(w, conv, press)).toMatchObject({ status: "expired" });
    expect(await send(w, conv, { ...press, at: Date.now() - 3_600_000 })).toMatchObject({ status: "expired", replay: true });
  });
});
