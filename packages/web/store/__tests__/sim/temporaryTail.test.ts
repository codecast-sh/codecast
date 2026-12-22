// Delete now names the end of the session the window holds. When the server says the window's messages differ from its own and
// nothing new happened (a batch sent twice with no uuids, a row above the newest edited while the window was closed), the window
// reads the end of the session once more and the person's next press applies. Nothing is deleted on a guess: the refused press
// deletes nothing, and a window that cannot say what the end holds is never matched.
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
  // What useConversationMessages registers: one more read of the newest page, which replaces the window.
  const reads: number[] = [];
  let unmount: (() => void) | null = null;
  // The session's view opening (the hook registers) and closing (it unregisters): a window that opens it again registers again.
  const open = () => w.run(async () => {
    const { registerTailRefetcher } = await import("../../temporarySlice");
    const { useInboxStore } = await import("../../inboxStore");
    unmount = registerTailRefetcher(k.ID, () => {
      reads.push(1);
      void user.query(api.conversations.listMessages, { conversation_id: k.ID, paginationOpts: { numItems: 50, cursor: null } } as any).then((res: any) => {
        useInboxStore.getState().setMessages(k.ID, [...(res?.page ?? [])].reverse(), { hasMoreAbove: res ? !res.isDone : false, initialized: true, answered: res });
      });
    });
  });
  const close = () => { unmount?.(); unmount = null; };
  await open();
  return { k, w, add, reads, open, close };
}

describe("a Delete now refused because the window's messages differ from the server's, with nothing new", () => {
  test("a batch with no uuids sent twice leaves two rows the window keeps one of: the refused press reads again and the next one applies", async () => {
    const { k, w, add, reads } = await start();
    const batch = [{ role: "assistant", content: "one", timestamp: now() }];
    await add(batch);
    await add(batch);
    await k.net.drain();
    await k.press(w, "mark");
    await k.net.drain({ horizonMs: 5000 });
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("active");
    expect(reads.length).toBe(1);
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("expired");
  }, 60_000);

  test("a row above the newest edited while the window was closed stays stale in its cache: the refused press reads again and the next one applies", async () => {
    const { k, w, add, reads } = await start(false);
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
    expect(reads.length).toBe(1);
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("expired");
  }, 60_000);

  // The first press after the session is opened again: the window's store still holds the stale copy (nothing in the hook heals a
  // cache that the tail does not cross), and the refusal reads the end of the session through the view's new registration.
  test("a row just behind the newest edited while the session was closed: opened again, the first press is refused and reads, the next applies", async () => {
    const { k, w, add, reads, open, close } = await start(false);
    const t = now();
    const old = [{ message_uuid: "a1", role: "assistant", content: "I", timestamp: t - 5000 }, { message_uuid: "a2", role: "assistant", content: "done", timestamp: t }];
    await add(old);
    const cached = k.backend.db._tables.messages.filter((m: any) => m.conversation_id === k.ID).map((m: any) => ({ ...m }));
    close();
    await add([{ ...old[0], content: "I looked at it and it is fine" }]);
    await w.run(() => (w.store.getState() as any).setMessages(k.ID, cached, { hasMoreAbove: false, initialized: true, lastTimestamp: t }));
    await open();
    await k.net.drain();
    await k.press(w, "mark");
    await k.net.drain({ horizonMs: 5000 });
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("active");
    expect(reads.length).toBe(1);
    await k.press(w, "del");
    await k.net.drain({ horizonMs: 5000 });
    expect(k.server()).toBe("expired");
  }, 60_000);

  test("a window that never reads again (none is mounted) is refused every time and deletes nothing", async () => {
    const { k, w, add } = await start();
    const batch = [{ role: "assistant", content: "one", timestamp: now() }];
    await add(batch);
    await add(batch);
    await w.run(async () => { const { registerTailRefetcher } = await import("../../temporarySlice"); registerTailRefetcher(k.ID, () => {})(); });
    await k.net.drain();
    await k.press(w, "mark");
    await k.net.drain({ horizonMs: 5000 });
    for (let i = 0; i < 3; i++) { await k.press(w, "del"); await k.net.drain({ horizonMs: 5000 }); }
    expect(k.server()).toBe("active");
  }, 60_000);
});
