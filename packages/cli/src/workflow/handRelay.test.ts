import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { HandRelay } from "./subjectLimit.js";

const MIN = 60_000;
const T0 = Date.parse("2026-12-30T00:00:00Z");

// A hand whose agents are out of usage until the minute given, polled once a minute through the real relay.
describe("a run's hand out of usage goes on as whichever agent has room", () => {
  beforeEach(() => { setSystemTime(new Date(T0)); });
  afterEach(() => { setSystemTime(); });

  const world = (spentUntil: Record<string, number>, first: string, refuse: (route: string, n: number) => boolean = () => false) => {
    const w = { agent: first, minute: 0, switches: [] as Array<[number, string]>, told: [] as string[] };
    const asked: Record<string, number> = {};
    const relay = new HandRelay({
      conversationId: "conv_hand", from: "conv_run", id: "run:r:review:limit",
      call: async (route, body) => {
        if (refuse(route, (asked[route] = (asked[route] ?? 0) + 1))) return null;
        if (route === "/cli/sessions/switch") { w.agent = String(body.agent_type); w.switches.push([w.minute, w.agent]); }
        else w.told.push(String(body.client_id));
        return { ok: true };
      },
    });
    /** The minute the hand first sat on an agent with room, told to go on if it was moved. */
    const works = async (max = 2000): Promise<number | null> => {
      for (; w.minute <= max; w.minute++) {
        setSystemTime(new Date(T0 + w.minute * MIN));
        const spent = w.minute < (spentUntil[w.agent] ?? 0);
        await relay.goesOn(spent ? "limit" : null, w.agent);
        if (!spent && w.told.length === w.switches.length) return w.minute;
      }
      return null;
    };
    return { w, works };
  };

  test("Codex spent for days, Claude with room: it moves once, after five minutes", async () => {
    const { w, works } = world({ codex: 7000 }, "codex");
    expect(await works()).toBe(6);
    expect(w.switches).toEqual([[5, "claude_code"]]);
  });

  test("both spent and the first back sooner: it goes back, and does not wait out the other", async () => {
    const { w, works } = world({ claude_code: 60, codex: 7000 }, "claude_code");
    const at = await works();
    expect(at).toBeGreaterThanOrEqual(60);
    expect(at).toBeLessThan(60 + 61);
    expect(w.agent).toBe("claude_code");
  });

  test("both spent for a day: it moves about once an hour, never every few minutes", async () => {
    const { w, works } = world({ claude_code: 1440, codex: 7000 }, "claude_code");
    expect(await works()).toBeLessThan(1440 + 61);
    expect(w.switches.length).toBeLessThan(30);
    expect(new Set(w.told).size).toBe(w.told.length); // each word to go on is its own message, none dropped as a repeat
  });

  test("a limit lifted before the five minutes moves nothing", async () => {
    const { w, works } = world({ codex: 4 }, "codex");
    expect(await works()).toBe(4);
    expect(w.switches).toEqual([]);
  });

  test("a switch or a message that did not get through is sent again", async () => {
    const { w, works } = world({ codex: 7000 }, "codex", (_route, n) => n === 1);
    expect(await works()).toBe(12);
    expect(w.switches).toHaveLength(1);
    expect(w.told).toHaveLength(1);
  });
});
