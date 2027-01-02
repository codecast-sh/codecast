// Endpoint discovery decides WHICH TRANSPORT a terminal gets, so its outcomes
// are behaviour, not plumbing: a wrong answer either hands you a shell on the
// wrong machine or makes a perfectly watchable pane look unreachable.

import { describe, expect, test, beforeEach, afterEach, mock } from "bun:test";

// jsdom-free stand-ins: the module only touches these two storages and fetch.
const store = new Map<string, string>();
const session = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
(globalThis as any).sessionStorage = {
  getItem: (k: string) => session.get(k) ?? null,
  setItem: (k: string, v: string) => void session.set(k, v),
  removeItem: (k: string) => void session.delete(k),
};

const { getTerminalEndpoint, lastDiscoveryFailure } = await import("../terminal/endpoint");
const { useInboxStore } = await import("../../store/inboxStore");
// Discovery asks only for someone signed in.
useInboxStore.setState({ currentUser: { _id: "u_me" } } as any);

/** A relay with one live daemon that posts its endpoint straight away. */
function oneDaemon(ep: typeof THIS_MACHINE) {
  return {
    mutation: async () => ({ commands: [{ command_id: "cmd-1" }] }),
    query: async () => ({
      executed_at: 1,
      result: JSON.stringify({ port: ep.port, token: ep.token, device_id: ep.deviceId, tmux: ep.tmux }),
    }),
  } as any;
}

/** What a daemon says to /term/alive: a current one, and one that predates it. */
const ALIVE = { ok: true, status: 200, json: async () => ({ service: "codecast" }) };
const OLDER_ALIVE = { ok: false, status: 404, json: async () => ({ error: "not found" }) };

/** A loopback probe that fails the way the browser reports it: a timeout
 *  (something is listening, nothing answered in time) or a rejection (blocked
 *  or refused before it went anywhere). `answers` is consumed in order; once
 *  exhausted the probe succeeds. */
function probeFails(...answers: ("timeout" | "rejected")[]) {
  const queue = [...answers];
  (globalThis as any).fetch = mock(async () => {
    const next = queue.shift();
    if (next === "timeout") throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    if (next === "rejected") throw new TypeError("Failed to fetch");
    return ALIVE;
  });
}

const THIS_MACHINE = { port: 41234, token: "tok", deviceId: "dev-here", tmux: true };

/** A loopback probe that answers only for the machine we say is here. */
function probeAnswers(ok: boolean) {
  (globalThis as any).fetch = mock(async (url: string) => {
    if (String(url).includes("/term/alive")) return ok ? ALIVE : { ok: false, status: 403 };
    throw new Error(`unexpected fetch ${url}`);
  });
}

/** A convex client whose targeted lookup finds nothing — the shape a machine
 *  that is asleep, or simply not this one, produces. */
const noDevices = { mutation: async () => ({ commands: [] }), query: async () => null } as any;

beforeEach(() => {
  store.clear();
  session.clear();
});
afterEach(() => {
  delete (globalThis as any).fetch;
});

describe("getTerminalEndpoint", () => {
  test("nobody signed in: no relay call, and no rejection", async () => {
    let asked = 0;
    const relay = { mutation: async () => { asked++; throw new Error("Not authenticated"); }, query: async () => null } as any;
    useInboxStore.setState({ currentUser: null } as any);
    expect(await getTerminalEndpoint(relay)).toBeNull();
    expect(asked).toBe(0);
    useInboxStore.setState({ currentUser: { _id: "u_me" } } as any);
    // A relay that refuses resolves to no machine rather than throwing.
    expect(await getTerminalEndpoint(relay)).toBeNull();
    expect(asked).toBe(1);
  });

  test("a cached endpoint that still answers is the local machine", async () => {
    session.set("cast_term_endpoint", JSON.stringify(THIS_MACHINE));
    probeAnswers(true);
    expect(await getTerminalEndpoint(noDevices)).toEqual(THIS_MACHINE);
    expect(lastDiscoveryFailure()).toBe("none");
  });

  test("asking for THIS machine by id hits the cache", async () => {
    session.set("cast_term_endpoint", JSON.stringify(THIS_MACHINE));
    probeAnswers(true);
    expect(await getTerminalEndpoint(noDevices, { deviceId: "dev-here" })).toEqual(THIS_MACHINE);
  });

  test("asking for ANOTHER machine resolves immediately, without discovery", async () => {
    // The live cache proves which machine the browser is on, so a different id
    // cannot be local. Spending the discovery budget to prove that would just
    // delay the relay by seconds every time a remote split opens.
    session.set("cast_term_endpoint", JSON.stringify(THIS_MACHINE));
    probeAnswers(true);
    const convex = { mutation: mock(async () => ({ commands: [] })), query: async () => null } as any;
    expect(await getTerminalEndpoint(convex, { deviceId: "dev-elsewhere" })).toBeNull();
    expect(lastDiscoveryFailure()).toBe("other-device");
    expect(convex.mutation).not.toHaveBeenCalled();
  });

  test("a cached endpoint for another machine is never handed back", async () => {
    // The most dangerous failure: probing the cache succeeds, and returning it
    // would attach a shell on the wrong machine.
    session.set("cast_term_endpoint", JSON.stringify({ ...THIS_MACHINE, deviceId: "dev-other" }));
    probeAnswers(true);
    expect(await getTerminalEndpoint(noDevices, { deviceId: "dev-here" })).toBeNull();
  });

  test("a targeted miss reports other-device, not a daemon failure", async () => {
    // Nothing cached, and the one device asked never answers: that is "the
    // pane is elsewhere", which is the relay's cue rather than an error.
    probeAnswers(false);
    expect(await getTerminalEndpoint(noDevices, { deviceId: "dev-elsewhere" })).toBeNull();
    expect(lastDiscoveryFailure()).toBe("other-device");
  });

  test("a broadcast miss with no devices still reports no-devices", async () => {
    probeAnswers(false);
    expect(await getTerminalEndpoint(noDevices)).toBeNull();
    expect(lastDiscoveryFailure()).toBe("no-devices");
  });

  test("a targeted miss does not evict a good local endpoint from the cache", async () => {
    // The cache is the browser's memory of its OWN machine. A question about
    // some other machine says nothing about it.
    session.set("cast_term_endpoint", JSON.stringify(THIS_MACHINE));
    probeAnswers(true);
    await getTerminalEndpoint(noDevices, { deviceId: "dev-elsewhere" });
    expect(session.get("cast_term_endpoint")).toBe(JSON.stringify(THIS_MACHINE));
  });

  test("the force-relay dev override makes every pane look remote", async () => {
    // Without it the relay transport is untestable on a single machine: the
    // loopback probe always wins.
    store.set("CAST_TERM_FORCE_RELAY", "1");
    session.set("cast_term_endpoint", JSON.stringify(THIS_MACHINE));
    probeAnswers(true);
    expect(await getTerminalEndpoint(noDevices)).toBeNull();
    expect(lastDiscoveryFailure()).toBe("other-device");
  });
});

describe("a daemon whose tmux listing hangs is still found", () => {
  // A file link loaded forever on a loaded Mac: its daemon served files in
  // milliseconds, but discovery waited on a tmux listing that never came.
  for (const [label, answer] of [["current", ALIVE], ["older, without /term/alive", OLDER_ALIVE]] as const) {
    test(`${label} daemon`, async () => {
      (globalThis as any).fetch = mock(async (url: string) => {
        if (String(url).includes("/term/sessions")) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
        return answer;
      });
      for (const tmux of [true, false]) {
        session.clear();
        const ep = { ...THIS_MACHINE, tmux };
        expect(await getTerminalEndpoint(oneDaemon(ep))).toEqual(ep);
        expect(lastDiscoveryFailure()).toBe("none");
      }
    });
  }
});

describe("another local server on a remembered port is not the daemon", () => {
  // Ports are OS-assigned, so a restarted daemon's old one can go to any dev
  // server, and many of those answer every path with open CORS.
  const html = (status: number) => new Response("<html></html>", { status });
  const json = (status: number, body: unknown) => Response.json(body, { status });
  for (const [label, reply] of [
    ["an HTML 200", () => html(200)],
    ["an HTML 404", () => html(404)],
    ["some other JSON 200", () => json(200, { ok: true })],
    ["some other JSON 404", () => json(404, { message: "Not Found" })],
    ["a null JSON 200", () => json(200, null)],
  ] as const) {
    test(`${label} falls through to the real daemon`, async () => {
      session.set("cast_term_endpoint", JSON.stringify({ ...THIS_MACHINE, port: 49999 }));
      (globalThis as any).fetch = mock(async (url: string) => (new URL(String(url)).port === "49999" ? reply() : ALIVE));
      expect(await getTerminalEndpoint(oneDaemon(THIS_MACHINE))).toEqual(THIS_MACHINE);
      expect(session.get("cast_term_endpoint")).toBe(JSON.stringify(THIS_MACHINE));
    });
  }
});

describe("why a probe missed", () => {
  test("a timed-out probe means the daemon is slow, not that the browser blocked it", async () => {
    // The daemon posted its endpoint through the relay, so it is alive; the
    // loopback port just did not answer in time. Restarting it, or hunting for
    // a browser permission, are both the wrong advice.
    probeFails("timeout", "timeout");
    expect(await getTerminalEndpoint(oneDaemon(THIS_MACHINE))).toBeNull();
    expect(lastDiscoveryFailure()).toBe("daemon-slow");
  });

  test("a rejected probe still reports probe-failed", async () => {
    probeFails("rejected");
    expect(await getTerminalEndpoint(oneDaemon(THIS_MACHINE))).toBeNull();
    expect(lastDiscoveryFailure()).toBe("probe-failed");
  });

  test("a daemon that times out once gets a slower second look", async () => {
    // A stall of a few seconds is the daemon's normal bad day under load; one
    // patient retry turns that from a dead end into a connection.
    probeFails("timeout");
    expect(await getTerminalEndpoint(oneDaemon(THIS_MACHINE))).toEqual(THIS_MACHINE);
    expect(lastDiscoveryFailure()).toBe("none");
    expect((globalThis as any).fetch).toHaveBeenCalledTimes(2);
  });

  test("a rejected probe is not retried", async () => {
    probeFails("rejected");
    await getTerminalEndpoint(oneDaemon(THIS_MACHINE));
    expect((globalThis as any).fetch).toHaveBeenCalledTimes(1);
  });
});

describe("a pane on a cloud host this laptop manages", () => {
  /** The relay: a targeted ask reaches the host's daemon, a broadcast this machine's. */
  function hostAndHere(host: { port: number; token: string; deviceId: string }) {
    return {
      mutation: async (_fn: unknown, args: { device_id?: string }) => ({
        commands: [{ command_id: args.device_id === host.deviceId ? "cmd-host" : "cmd-here" }],
      }),
      query: async (_fn: unknown, args: { command_id: string }) => {
        const ep = args.command_id === "cmd-host" ? host : THIS_MACHINE;
        return { executed_at: 1, result: JSON.stringify({ port: ep.port, token: ep.token, device_id: ep.deviceId, tmux: true }) };
      },
    } as any;
  }

  /** Loopback as the browser sees it: this machine's daemon answers, the host's
   *  own port is not here, and this daemon forwards (or refuses) the host. */
  function loopback(opts: { hostPort: number; forwardTo: number | null }) {
    const calls: string[] = [];
    (globalThis as any).fetch = mock(async (url: string, init?: { method?: string }) => {
      const u = new URL(String(url));
      calls.push(`${init?.method ?? "GET"} ${u.port}${u.pathname}`);
      const port = Number(u.port);
      if (u.pathname === "/term/forward") {
        return opts.forwardTo === null
          ? { ok: false, json: async () => ({ error: "not a host" }) }
          : { ok: true, json: async () => ({ port: opts.forwardTo }) };
      }
      if (port === opts.hostPort) throw new TypeError("Failed to fetch");
      return ALIVE;
    });
    return calls;
  }

  test("reaches the host's own server through this machine's daemon", async () => {
    const host = { port: 50001, token: "host-tok", deviceId: "cloud-a" };
    const calls = loopback({ hostPort: 50001, forwardTo: 60001 });
    const ep = await getTerminalEndpoint(hostAndHere(host), { deviceId: "cloud-a" });
    expect(ep).toEqual({ port: 60001, token: "host-tok", deviceId: "cloud-a", tmux: true });
    expect(lastDiscoveryFailure()).toBe("none");
    expect(calls).toContain(`POST ${THIS_MACHINE.port}/term/forward`);
  });

  test("a daemon that cannot reach the host leaves the relay path", async () => {
    const host = { port: 50002, token: "host-tok", deviceId: "cloud-b" };
    loopback({ hostPort: 50002, forwardTo: null });
    expect(await getTerminalEndpoint(hostAndHere(host), { deviceId: "cloud-b" })).toBeNull();
    expect(lastDiscoveryFailure()).toBe("other-device");
  });

  test("the relay dev switch still forces the relay", async () => {
    const host = { port: 50003, token: "host-tok", deviceId: "cloud-c" };
    const calls = loopback({ hostPort: 50003, forwardTo: 60003 });
    store.set("CAST_TERM_FORCE_RELAY", "1");
    try {
      expect(await getTerminalEndpoint(hostAndHere(host), { deviceId: "cloud-c" })).toBeNull();
      expect(calls.some((c) => c.includes("/term/forward"))).toBe(false);
    } finally {
      store.delete("CAST_TERM_FORCE_RELAY");
    }
  });
});
