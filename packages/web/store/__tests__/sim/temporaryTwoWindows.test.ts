// What every window of a laptop (a host and a follower) and a phone show once presses on the temporary controls have settled, over
// the sim backend and the real store, outbox and server functions: the follower's Delete now, then the session kept or revived.
import { afterEach, describe, expect, test } from "bun:test";
import { kit, advance } from "./temporaryKit";
import { uninstallRealm } from "./realm";

afterEach(() => uninstallRealm());

const WINDOWS = ["lap-host", "lap-w1", "ph0-host"];
const SEEDS = [1, 2, 3, 4, 5, 6];

async function start(seed: number) {
  const k = kit(seed);
  await k.device("lap").start({ followers: 1 });
  await k.device("ph0").start();
  for (const w of k.windows.values()) await k.wire(w);
  await k.net.drain();
  k.net.mode = "interleave" as any;
  return { k, W: (n: string) => k.windows.get(n)! };
}

/** What each window shows against the server's row: the row's phase and whether the session is hidden. */
function disagreements(k: Awaited<ReturnType<typeof start>>["k"], W: (n: string) => any): string[] {
  const server = k.server();
  const as = (z: string) => (z === "kept" ? "none" : z);
  const out: string[] = [];
  for (const n of WINDOWS) {
    if (as(k.shown(W(n))) !== as(server)) out.push(`${n} shows ${k.shown(W(n))}, server ${server}`);
    if (k.hidden(W(n)) !== (server === "expired")) out.push(`${n} hidden ${k.hidden(W(n))}, server ${server}`);
  }
  return out;
}

type Step = [window: string, what: "mark" | "del" | "keep" | "say", how?: "fail"];
const ORDERS: Record<string, Step[]> = {
  "the follower's Delete now, then the phone keeps it": [["lap-host", "mark"], ["lap-w1", "del"], ["ph0-host", "keep"]],
  "the follower's Delete now, then the follower keeps it": [["lap-host", "mark"], ["lap-w1", "del"], ["lap-w1", "keep"]],
  "the follower's Delete now, then a new message revives it": [["lap-host", "mark"], ["lap-w1", "del"], ["-", "say"]],
  "the follower's Delete now fails to send, then the phone keeps it": [["lap-host", "mark"], ["lap-w1", "del", "fail"], ["ph0-host", "keep"]],
  "the follower's Delete now fails to send, then a new message arrives": [["lap-host", "mark"], ["lap-w1", "del", "fail"], ["-", "say"]],
  "the host's Delete now, then the phone keeps it": [["lap-host", "mark"], ["lap-host", "del"], ["ph0-host", "keep"]],
};

describe("every window shows the server's state once a press has settled", () => {
  for (const [name, order] of Object.entries(ORDERS)) {
    test(`${name}, in every arrival order`, async () => {
      const wrong: string[] = [];
      for (const seed of SEEDS) {
        const { k, W } = await start(seed);
        for (const [w, what, how] of order) {
          if (how === "fail") k.failNext.set(w, 1);
          if (what === "say") await k.say(`m${seed}`);
          else await k.press(W(w), what);
          await k.net.drain({ horizonMs: 5000 });
        }
        for (const d of disagreements(k, W)) wrong.push(`seed ${seed}: ${d}`);
        uninstallRealm();
      }
      expect(wrong).toEqual([]);
    }, 120_000);
  }
});

// A Keep that applied on the server whose answer never reached the window (the outbox sends it again): the phone makes the session
// temporary again, or deletes it, before the resend. The resent Keep is ignored, its answer says what the row is now, and every window
// shows that row once the resend has been answered, with no push to wait for.
describe("a Keep whose answer was lost", () => {
  for (const who of ["lap-host", "lap-w1"]) for (const then of [["mark"], ["mark", "del"]] as const) {
    test(`${who}, then the phone presses ${then.join(" and ")}, then the Keep is sent again`, async () => {
      const { k, W } = await start(7);
      await k.press(W("lap-host"), "mark");
      await k.net.drain({ horizonMs: 5000 });
      W(who).dropResponse(1);
      await k.press(W(who), "keep");
      for (let i = 0; i < 400 && !(k.server() === "kept" && W(who).outbox.size && (W(who) as any).dropResponses === 0); i++) await k.net.step();
      expect(k.server()).toBe("kept");
      const conn = (c: any) => c === `conn:${who}` || c.startsWith(`timer:${who}`);
      await k.net.drain({ horizonMs: 0, only: (c: any) => !conn(c) });
      for (const p of then) { await k.press(W("ph0-host"), p as any); await k.net.drain({ horizonMs: 100, only: (c: any) => !conn(c) }); }
      await k.net.drain({ horizonMs: 120_000 });
      await W(who).run(() => (W(who).store.getState() as any)._drainOutbox());
      await k.net.drain({ horizonMs: 120_000 });
      expect(k.server()).toBe(then[then.length - 1] === "del" ? "expired" : "active");
      expect(disagreements(k, W)).toEqual([]);
    }, 60_000);
  }
});
