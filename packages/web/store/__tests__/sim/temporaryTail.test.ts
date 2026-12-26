// Delete now reads the end of the session once before it asks, in the sim's windows over the sim backend. When the window shows the
// session as the server holds it, the first press deletes. When it does not (a row above the newest edited while the window was
// closed, so its cache is stale), the review puts the rows on screen and no press is sent: nothing is deleted on a guess, and the
// person's next press applies. A window with no session view mounted cannot read, so it is refused every time and deletes nothing.
import { afterEach, describe, expect, test } from "bun:test";
import { api } from "@codecast/convex/convex/_generated/api";
import { kit, now } from "./temporaryKit";
import { uninstallRealm } from "./realm";

afterEach(() => uninstallRealm());

// `live: false`: the window's own live tail is not mounted, as when it was closed (the live tail from the first message would
// heal a stale cache by itself).
async function start(live = true) {
  const k = kit(7);
  await k.device("ph0").start();
  if (live) for (const w of k.windows.values()) await k.wire(w);
  await k.net.drain();
  const w = k.windows.get("ph0-host")!;
  const user = k.backend.clientFor({ kind: "user", userId: k.userId });
  const add = (messages: any[]) => user.mutation(api.messages.addMessages, { conversation_id: k.ID, messages });
  return { k, w, add };
}

describe("a Delete now pressed while the window's messages differ from the server's, with nothing new", () => {
  test("a batch with no uuids sent twice leaves two rows the window keeps one of: the rows count as held and the first press applies", async () => {
    const { k, w, add } = await start();
    const batch = [{ role: "assistant", content: "one", timestamp: now() }];
    await add(batch);
    await add(batch);
    await k.net.drain();
    await k.press(w, "mark");
    await k.net.drain({ horizonMs: 5000 });
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.reviews.lines).toEqual([]);
    expect(k.server()).toBe("expired");
  }, 60_000);

  test("a row above the newest edited while the window was closed stays stale in its cache: the first press loads it and sends nothing, the next applies", async () => {
    const { k, w, add } = await start(false);
    const t = now();
    const old = [{ message_uuid: "a1", role: "assistant", content: "I", timestamp: t - 5000 }, { message_uuid: "a2", role: "assistant", content: "done", timestamp: t }];
    await add(old);
    const cached = k.backend.db._tables.messages.filter((m: any) => m.conversation_id === k.ID).map((m: any) => ({ ...m }));
    await add([{ ...old[0], content: "I looked at it and it is fine" }]);
    await w.run(() => (w.store.getState() as any).setMessages(k.ID, cached, { hasMoreAbove: false, initialized: true, lastTimestamp: t }));
    await k.net.drain();
    await k.press(w, "mark");
    await k.net.drain({ horizonMs: 5000 });
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("active");
    expect(k.reviews.lines).toEqual(["New messages just loaded. Look at them, then press Delete now again"]);
    expect(k.events.some((e) => /deleteTemporaryNow/.test(JSON.stringify(e)))).toBe(false);
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("expired");
    expect(k.reviews.lines).toHaveLength(1);
  }, 60_000);

  test("a window that mounts no session view cannot read: it is refused every time and deletes nothing", async () => {
    const { k, w, add } = await start();
    const batch = [{ role: "assistant", content: "one", timestamp: now() }];
    await add(batch);
    await add(batch);
    await k.net.drain();
    await k.press(w, "mark");
    await k.net.drain({ horizonMs: 5000 });
    for (let i = 0; i < 3; i++) { await k.press(w, "del", { view: false }); await k.net.drain({ horizonMs: 5000 }); }
    expect(k.server()).toBe("active");
    expect(k.reviews.lines).toEqual(Array(3).fill("Delete now needs a connection"));
  }, 60_000);
});
