import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { ClientCertError } from "./clientCertNet.js";
import { AuthExpiredError, SyncService, isAuthError, type TokenRejectionHooks } from "./syncService.js";

// On 2026-12-07 one daemon whose token the server refused kept calling at
// 5-11k refused calls an hour: the log uploader, the pending-message poll,
// transcript sync and conversation create each ran their own retry timer, and
// the refusal text ("Unauthorized: invalid API token", wrapped in Convex's
// "[Request ID: x] Server Error" envelope) never counted as an auth error.

const REFUSAL = "[Request ID: 3f9a] Server Error\nUncaught Error: Unauthorized: invalid API token\n    at handler (../convex/daemonLogs.ts:60:11)";
const SESSION_REFUSAL = "[Request ID: 3f9a] Server Error\nUncaught Error: Authentication failed: invalid token or session";

// What prod (self-hosted Convex) answers a function that threw: HTTP 200 with
// the error envelope, read off convex.codecast.sh. Hosted Convex sends the same
// body as HTTP 560 (STATUS_CODE_UDF_FAILED).
function refusingServer(status: 200 | 560 = 200) {
  const calls: string[] = [];
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (input: any) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ status: "error", errorMessage: REFUSAL, logLines: [] }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as any);
  return { calls, restore: () => fetchSpy.mockRestore() };
}

// The daemon's wiring (daemon.ts: handleAuthFailure / tokenRejected): five
// refusals in a row mark the token rejected, and a heartbeat that lands
// clears it.
function daemonLikeHooks(threshold = 5) {
  const state = { failures: 0, expired: false };
  const hooks: TokenRejectionHooks = {
    rejected: () => {
      if (state.expired) return;
      state.failures++;
      if (state.failures >= threshold) state.expired = true;
    },
    blocked: () => state.expired,
  };
  return { state, hooks };
}

const makeSync = () => new SyncService({ convexUrl: "http://convex.invalid", userId: "u", authToken: "tok" });

let server: ReturnType<typeof refusingServer> | null = null;
afterEach(() => {
  server?.restore();
  server = null;
});

describe("isAuthError", () => {
  it("a client certificate error is not a token refusal, even when the server's name says auth and the certificate expired", () => {
    const text = "The TLS connection to https://auth.corp failed, and a client certificate is set for it: the server may have rejected it. It expired on 2026-01-01. Check it with: cast server cert show. Replace it with: cast server cert set --server https://auth.corp";
    expect(isAuthError(new ClientCertError(text))).toBe(false);
    expect(isAuthError(new Error(text))).toBe(false);
    expect(isAuthError(new Error(`[Request ID: x] Server Error\nUncaught Error: ${text}`))).toBe(false);
    expect(isAuthError(new Error("The auth token expired"))).toBe(true);
  });

  it("counts a function's own auth refusal inside Convex's error envelope", () => {
    expect(isAuthError(new Error(REFUSAL))).toBe(true);
    expect(isAuthError(new Error(SESSION_REFUSAL))).toBe(true);
    expect(isAuthError("Unauthorized: invalid API token")).toBe(true);
  });

  it("counts the device binding's refusal", () => {
    expect(isAuthError("This token is bound to a different machine. Run `cast auth` on this machine to mint its own.")).toBe(true);
  });

  it("still treats outages and transient function errors as not auth", () => {
    expect(isAuthError(new Error("invalid token (Request ID: abc123)"))).toBe(false);
    expect(isAuthError(new Error("[Request ID: x] Server Error"))).toBe(false);
    expect(isAuthError(new Error("[Request ID: x] Server Error\nUncaught Error: auth check timeout, token expired?"))).toBe(false);
    expect(isAuthError(new Error("[Request ID: x] Server Error\nUncaught Error: Session moved to another account as jx74yqy"))).toBe(false);
    expect(isAuthError(new Error("[Request ID: x] Server Error\nUncaught Error: Unauthorized"))).toBe(false);
  });
});

describe("a rejected token stops every loop's calls", () => {
  // One simulated hour of the loops that kept calling on Dec 7, at their
  // fastest cadence: log upload every 5s, pending-message poll, transcript
  // ingest and conversation create, all through the daemon's one SyncService.
  async function anHourOfLoops(sync: SyncService): Promise<number> {
    let attempted = 0;
    for (let tick = 0; tick < 720; tick++) {
      attempted += 4;
      await sync.syncLogs([{ level: "info", message: "beat", timestamp: tick }]);
      await sync.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, { api_token: "tok", device_id: "d" }).catch(() => {});
      await sync.getClient().query("messages:existingMessageUuids" as any, { api_token: "tok" }).catch(() => {});
      await sync.getClient().mutation("conversations:createConversation" as any, { api_token: "tok" }).catch(() => {});
    }
    return attempted;
  }

  it("without the hooks every attempt reaches the server", async () => {
    server = refusingServer();
    const attempted = await anHourOfLoops(makeSync());
    expect(server.calls.length).toBe(attempted);
  });

  it("with them the server sees the threshold's worth of calls, then none", async () => {
    server = refusingServer(200);
    const sync = makeSync();
    const { state, hooks } = daemonLikeHooks(5);
    sync.setTokenRejectionHooks(hooks);
    const attempted = await anHourOfLoops(sync);
    expect(attempted).toBe(2880);
    expect(state.expired).toBe(true);
    expect(server.calls.length).toBe(5);
  });

  it("the same holds when the refusal comes as hosted Convex's HTTP 560", async () => {
    server = refusingServer(560);
    const sync = makeSync();
    const { state, hooks } = daemonLikeHooks(5);
    sync.setTokenRejectionHooks(hooks);
    expect(await anHourOfLoops(sync)).toBe(2880);
    expect(state.expired).toBe(true);
    expect(server.calls.length).toBe(5);
  });

  it("a refusal the caller swallows still counts (the log uploader returns null on any error)", async () => {
    server = refusingServer();
    const sync = makeSync();
    const { state, hooks } = daemonLikeHooks(5);
    sync.setTokenRejectionHooks(hooks);
    expect(await sync.syncLogs([{ level: "info", message: "x", timestamp: 1 }])).toBeNull();
    expect(state.failures).toBe(1);
  });

  it("a blocked call fails as AuthExpiredError without touching the network", async () => {
    server = refusingServer();
    const sync = makeSync();
    sync.setTokenRejectionHooks({ rejected: () => {}, blocked: () => true });
    await expect(sync.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, {})).rejects.toBeInstanceOf(AuthExpiredError);
    expect(server.calls.length).toBe(0);
  });

  it("calls resume once the token is accepted again", async () => {
    server = refusingServer();
    const sync = makeSync();
    const { state, hooks } = daemonLikeHooks(5);
    sync.setTokenRejectionHooks(hooks);
    await anHourOfLoops(sync);
    expect(server.calls.length).toBe(5);
    // What the heartbeat does when a beat lands (daemon.ts sendHeartbeat).
    state.expired = false;
    state.failures = 0;
    await sync.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, {}).catch(() => {});
    expect(server.calls.length).toBe(6);
  });

  it("a successful answer is not inspected or counted", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () =>
      new Response(JSON.stringify({ status: "success", value: [], logLines: [] }), { status: 200 })) as any);
    try {
      const sync = makeSync();
      const { state, hooks } = daemonLikeHooks(5);
      sync.setTokenRejectionHooks(hooks);
      expect(await sync.getClient().query("pendingMessages:getPendingMessagesForDaemon" as any, {})).toEqual([]);
      expect(state.failures).toBe(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
