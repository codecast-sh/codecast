// The laptop end of `cast imsg` from a cloud host: a host reaches Messages
// only on its own grant (never the apps grant, never on a shared host), the
// grant's session scope and expiry hold, a revoke cuts a live socket, and an
// allowed request reaches the verb runner with the host session's id and only
// the fields a verb reads.
import { describe, expect, test } from "bun:test";
import type { CloudHost } from "../browser/cloudHost.js";
import { hostHasLaptopGrant } from "../browser/cloudHost.js";
import { imsgRemoteRefusal, runRemote, serveImsgSocket } from "./remote.js";
import { ImsgRefusal } from "./verbs.js";
import { CLOSE_NOT_GRANTED } from "../computer/remoteServe.js";

const host = (extra: Partial<CloudHost> = {}): CloudHost => ({ id: "h1", ...extra }) as CloudHost;
const req = (method = "ls", session: string | null = "s1") => ({ host: "h1", session, method });

describe("imsgRemoteRefusal", () => {
  test("no grant asks the person with the grant command", () => {
    const why = imsgRemoteRefusal(host(), req(), "mac", 0)!;
    expect(why).toContain("has not let this host reach its Messages");
    expect(why).toContain("cast imsg remote grant --host h1");
  });

  test("the apps grant is not a Messages grant", () => {
    expect(imsgRemoteRefusal(host({ laptopComputer: { grantedAt: 0 } }), req(), "mac", 0)).toContain("has not let this host");
  });

  test("a shared host is never served", () => {
    expect(imsgRemoteRefusal(host({ shared: true, laptopMessages: { grantedAt: 0 } } as any), req(), "mac", 0)).toContain("never shares its Messages");
  });

  test("session scope, expiry and unknown verbs", () => {
    const scoped = host({ laptopMessages: { grantedAt: 0, sessions: ["s2"] } });
    expect(imsgRemoteRefusal(scoped, req("ls", "s1"), "mac", 0)).toContain("reach its Messages");
    expect(imsgRemoteRefusal(scoped, req("ls", "s2"), "mac", 0)).toBeNull();
    expect(imsgRemoteRefusal(host({ laptopMessages: { grantedAt: 0, expiresAt: 10 } }), req(), "mac", 20)).toContain("expired");
    expect(imsgRemoteRefusal(host({ laptopMessages: { grantedAt: 0 } }), req("enable"), "mac", 0)).toContain("not a cast imsg verb");
  });

  test("a call that names no session is refused, even on a granted host", () => {
    expect(imsgRemoteRefusal(host({ laptopMessages: { grantedAt: 0 } }), req("ls", null), "mac", 0)).toContain("names none");
  });

  test("a Messages grant alone keeps the host's link", () => {
    expect(hostHasLaptopGrant({ laptopMessages: { grantedAt: 0 } })).toBe(true);
    expect(hostHasLaptopGrant({})).toBe(false);
  });
});

function fakeSocket() {
  const sent: any[] = [];
  const handlers: Record<string, (...a: any[]) => void> = {};
  let closedWith: number | null = null;
  return {
    sent,
    get closedWith() { return closedWith; },
    emit: (raw: string) => handlers.message?.(raw, false),
    ws: {
      send: (d: string | Buffer) => sent.push(JSON.parse(String(d))),
      close: (code?: number) => { closedWith = code ?? 1000; handlers.close?.(); },
      on: (event: string, fn: (...a: any[]) => void) => { handlers[event] = fn; },
    },
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

test("runRemote refuses before reaching for a laptop when this shell is in no session", async () => {
  await expect(runRemote("ls", {}, { on: "laptop", session: null, home: "/nonexistent" })).rejects.toThrow("in none");
});

describe("serveImsgSocket", () => {
  test("runs an allowed verb with the host session and only a verb's fields", async () => {
    const s = fakeSocket();
    const calls: any[] = [];
    serveImsgSocket(s.ws, {
      host: "h1", session: "s1", laptop: "mac", log: () => {}, sweepMs: 60_000,
      hostEntry: () => host({ laptopMessages: { grantedAt: 0 } }),
      run: async (verb, args, session) => (calls.push({ verb, args, session }), { chats: [] }),
    });
    s.emit(JSON.stringify({ id: 4, verb: "read", args: { who: "10", limit: 5, socketPath: "/tmp/x", backend: "evil" } }));
    await settle();
    expect(calls).toEqual([{ verb: "read", args: { who: "10", limit: 5 }, session: "s1" }]);
    expect(s.sent).toEqual([{ id: 4, ok: true, result: { chats: [] } }]);
    s.ws.close();
  });

  test("a refusal from the verb runner (the privacy check) comes back with its code", async () => {
    const s = fakeSocket();
    serveImsgSocket(s.ws, {
      host: "h1", session: "s1", laptop: "mac", log: () => {}, sweepMs: 60_000,
      hostEntry: () => host({ laptopMessages: { grantedAt: 0 } }),
      run: async () => { throw new ImsgRefusal("Your team can read this session.", "REFUSED"); },
    });
    s.emit(JSON.stringify({ id: 1, verb: "ls" }));
    await settle();
    expect(s.sent[0]).toEqual({ id: 1, ok: false, error: { code: "REFUSED", message: "Your team can read this session." } });
    s.ws.close();
  });

  test("no grant: refused before anything runs, and a revoke cuts the socket", async () => {
    const s = fakeSocket();
    let granted = true;
    let ran = 0;
    serveImsgSocket(s.ws, {
      host: "h1", session: "s1", laptop: "mac", log: () => {}, sweepMs: 10,
      hostEntry: () => host(granted ? { laptopMessages: { grantedAt: 0 } } : {}),
      run: async () => (ran++, {}),
    });
    granted = false;
    s.emit(JSON.stringify({ id: 2, verb: "unread" }));
    await settle();
    expect(ran).toBe(0);
    expect(s.sent[0].error.code).toBe("remote_refused");
    await settle();
    expect(s.closedWith).toBe(CLOSE_NOT_GRANTED);
  });
});
