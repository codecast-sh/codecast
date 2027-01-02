import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { HandRelay, parkOf } from "./subjectLimit.js";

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

  /** Read once a minute; `shown` is what the row says at that minute for the agent it is on. */
  const read = async (shown: (agent: string, minute: number) => string | null, until: number, first = "claude_code") => {
    const { w, relay } = signIn(first);
    const waits: number[] = [];
    for (let m = 0; m <= until; m++) {
      setSystemTime(new Date(T0 + m * MIN));
      await relay.goesOn(shown(w.agent, m), w.agent);
      if (relay.waits) waits.push(m);
    }
    return { ...w, waits };
  };
  const signIn = (first: string) => {
    const w = { agent: first, switches: [] as string[], told: [] as string[] };
    const relay = new HandRelay({ conversationId: "conv_hand", id: "run:r:review:limit", call: async (route, body) => {
      if (route === "/cli/sessions/switch") w.switches.push((w.agent = String(body.agent_type)));
      else w.told.push(String(body.body));
      return { ok: true };
    } });
    return { w, relay };
  };

  test("a login that fails moves it at once, and the old agent's error still on the row a while is waited out", async () => {
    const r = await read((_agent, m) => (m < 3 ? "auth" : null), 10);
    expect(r.switches).toEqual(["codex"]);
    expect(r.told).toHaveLength(1);
    expect(r.told[0]).toContain("was signed out");
    expect(r.waits).toEqual([0, 1, 2]);
  });

  test("a model its login is refused moves it at once, as a failed login does; any other error moves nothing", async () => {
    const refused = `{"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account.","code":"model_not_found"}}`;
    const on = (session_error: string, blocked_on = "error") => parkOf({ blocked_on, session_error });
    expect([on(refused), on("API Error: 500"), on(refused, "limit"), parkOf({})]).toEqual(["model", "error", "limit", null]);
    const r = await read((_agent, m) => (m < 3 ? on(refused) : null), 10);
    expect(r.switches).toEqual(["codex"]);
    expect(r.told[0]).toContain("was refused its model");
    expect((await read(() => on("API Error: 500"), 10)).switches).toEqual([]);
  });

  // chg-313's reviewer, 2027-01-02: restarting it as Claude cleared the refused model's text and left the row on "error".
  test("moved off a refused model, the error left on the row without its text is waited out, and one that stays is not", async () => {
    const r = await read((_agent, m) => (m === 0 ? "model" : m < 3 ? "error" : null), 10);
    expect(r.switches).toEqual(["codex"]);
    expect(r.told).toHaveLength(1);
    expect(r.waits).toEqual([0, 1, 2]);
    expect((await read((_agent, m) => (m === 0 ? "model" : "error"), 60)).waits).toEqual([0, 1, 2, 3, 4]);
    expect((await read(() => "error", 10)).waits).toEqual([]);
  });

  test("both signed out: one move, then nothing waits, so the station fails on the login", async () => {
    const r = await read(() => "auth", 60);
    expect(r.switches).toEqual(["codex"]);
    expect(r.waits).toEqual([0, 1, 2, 3, 4]);
  });

  test("one signed out, the other out of usage: it stays for the usage, is told to go on after each wait, and never goes back to the dead login", async () => {
    const r = await read((agent) => (agent === "codex" ? "limit" : "auth"), 300);
    expect(r.switches).toEqual(["codex"]);
    expect(r.told.length).toBeGreaterThan(3); // the move itself, then a word as its usage may have come back
    expect(r.told.length).toBeLessThan(10);
    expect(r.told.at(-1)).toContain("may have room again");
  });

  test("a switch or a message that did not get through is sent again", async () => {
    const { w, works } = world({ codex: 7000 }, "codex", (_route, n) => n === 1);
    expect(await works()).toBe(12);
    expect(w.switches).toHaveLength(1);
    expect(w.told).toHaveLength(1);
  });

  /** A hand whose machine knows what its accounts have left. */
  const knowing = async (rooms: Record<string, boolean | null>, minutes: number, first = "codex") => {
    const w = { agent: first, switches: [] as Array<[number, string]> };
    const relay = new HandRelay({
      conversationId: "conv_hand", id: "run:r:review:limit",
      rooms: async (agent) => ({ own: rooms[agent] ?? null, other: rooms[agent === "codex" ? "claude_code" : "codex"] ?? null }),
      call: async (route, body) => { if (route === "/cli/sessions/switch") w.switches.push([minute, (w.agent = String(body.agent_type))]); return { ok: true }; },
    });
    let minute = 0;
    for (; minute <= minutes; minute++) {
      setSystemTime(new Date(T0 + minute * MIN));
      await relay.goesOn(rooms[w.agent] === true ? null : "limit", w.agent);
    }
    return w.switches;
  };

  test("the other agent is known to be spent: it is not moved there, however long it waits, and is once that one has room", async () => {
    const rooms: Record<string, boolean | null> = { codex: false, claude_code: false };
    expect(await knowing(rooms, 300, "claude_code")).toEqual([]);
    expect(await knowing({ codex: true, claude_code: null }, 30, "claude_code")).toEqual([[5, "codex"]]);
  });

  // Parked at its limit until a word reaches it once its own account has reset, as a hand is with recovery off.
  const staying = async (own: (minute: number) => boolean | null, resets: number, minutes: number) => {
    const w = { switches: 0, told: [] as Array<[number, string]>, worksAt: null as number | null };
    let minute = 0;
    const relay = new HandRelay({
      conversationId: "conv_hand", id: "run:r:review:limit",
      rooms: async () => ({ own: own(minute), other: false }),
      call: async (route, body) => {
        if (route === "/cli/sessions/switch") w.switches++;
        else { w.told.push([minute, String(body.body)]); if (minute >= resets) w.worksAt ??= minute; }
        return { ok: true };
      },
    });
    for (; minute <= minutes && w.worksAt === null; minute++) {
      setSystemTime(new Date(T0 + minute * MIN));
      await relay.goesOn("limit", "claude_code");
    }
    return w;
  };

  test("the other stays spent and its own gets room back: it is not switched, and is told to go on", async () => {
    const w = await staying((m) => m >= 120, 120, 2880);
    expect(w.switches).toBe(0);
    expect(w.told).toHaveLength(1); // no word while its own was known to be spent
    expect(w.worksAt).toBeGreaterThanOrEqual(120);
    expect(w.worksAt).toBeLessThanOrEqual(126);
    expect(w.told[0]![1]).toContain("may have room again");
    expect(w.told[0]![1]).not.toContain("another one");
  });

  test("the other spent and its own unknown: it is told to go on after a wait that grows to an hour", async () => {
    const w = await staying(() => null, 1440, 2880);
    expect(w.switches).toBe(0);
    expect(w.worksAt).toBeLessThanOrEqual(1440 + 61);
    expect(w.told.slice(0, 3).map(([m]) => m)).toEqual([5, 16, 37]);
    expect(w.told.length).toBeLessThan(30);
  });

  test("its own agent known to be spent and the other to have room: it moves at once", async () => {
    expect(await knowing({ codex: false, claude_code: true }, 30)).toEqual([[0, "claude_code"]]);
  });

  test("nothing known: it moves after the five minutes, as before", async () => {
    expect((await knowing({}, 6))[0]).toEqual([5, "claude_code"]);
  });
});
