import { describe, test, expect, afterEach } from "bun:test";
import { cliFetch, cliFetchRead, cliSearchRequest, isLoadShed, isWriteConflict } from "./cliHttp.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function timeoutError(): Error {
  return Object.assign(new Error("aborted"), { name: "TimeoutError" });
}

describe("cliFetch", () => {
  test("returns the response on first success without retrying", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await cliFetch("https://x/cli/read", { method: "POST" }, { retries: 2 });
    expect(res.status).toBe(200);
    expect(calls).toBe(1);
  });

  test("a lost write race is sent again even for a create, since nothing was applied; another error is not", async () => {
    const conflict = JSON.stringify({ error: 'Documents read from or written to the "sync_heads" table changed while this mutation was being run and on every subsequent retry' });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return calls < 3 ? new Response(conflict, { status: 500 }) : new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await cliFetch("https://x/cli/spawn", { method: "POST" });
    expect([res.status, calls]).toEqual([200, 3]);

    calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 500 }); }) as unknown as typeof fetch;
    expect((await cliFetch("https://x/cli/spawn", { method: "POST" })).status).toBe(500);
    expect(calls).toBe(1);
  }, 30_000);

  test("does NOT retry by default (retries=0) on timeout", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw timeoutError();
    }) as unknown as typeof fetch;

    await expect(cliFetch("https://x/cli/work/create", { method: "POST" })).rejects.toThrow(/timed out/);
    expect(calls).toBe(1);
  });

  test("retries on timeout up to the limit, then succeeds", async () => {
    let calls = 0;
    const retried: number[] = [];
    globalThis.fetch = (async () => {
      calls++;
      if (calls < 3) throw timeoutError();
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await cliFetch(
      "https://x/cli/feed",
      { method: "POST" },
      { retries: 2, onRetry: (i) => retried.push(i.attempt) },
    );
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
    expect(retried).toEqual([0, 1]);
  });

  test("retries on 5xx then returns the last response when exhausted", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("boom", { status: 503 });
    }) as unknown as typeof fetch;

    const res = await cliFetch("https://x/cli/search", { method: "POST" }, { retries: 1 });
    expect(res.status).toBe(503);
    expect(calls).toBe(2); // initial + 1 retry, then gives up and returns it
  });

  test("does not retry 4xx (client error is not transient)", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("nope", { status: 401 });
    }) as unknown as typeof fetch;

    const res = await cliFetch("https://x/cli/work/list", { method: "POST" }, { retries: 3 });
    expect(res.status).toBe(401);
    expect(calls).toBe(1);
  });

  test("cliFetchRead retries once by default on a transient timeout", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) throw timeoutError();
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await cliFetchRead("https://x/cli/feed", { method: "POST" });
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });

  test("throws a legible timeout error after exhausting retries", async () => {
    globalThis.fetch = (async () => {
      throw timeoutError();
    }) as unknown as typeof fetch;

    await expect(
      cliFetch("https://x/cli/tree", { method: "POST" }, { retries: 1, timeoutMs: 1234 }),
    ).rejects.toThrow(/timed out after 1234ms/);
  });
});

describe("isLoadShed", () => {
  test("Convex's load refusals, from its client and as a CLI route relays them, and nothing the server decided", () => {
    expect(isLoadShed(new Error('{"code":"TooManyConcurrentRequests","message":"Too many concurrent requests. Your backend is limited to 64 concurrent mutations."}'))).toBe(true);
    expect(isLoadShed(new Error('{"code":"ExpiredInQueue","message":"Too many concurrent requests in a short period of time."}'))).toBe(true);
    // lib/cliErrorStatus.ts answers a throw as a 500 with its message alone: the code does not reach the CLI.
    expect(isLoadShed(new Error("Too many concurrent requests in a short period of time. Spread out your requests out over time or throttle them to avoid errors."))).toBe(true);
    expect(isLoadShed("Too many concurrent requests. Your backend is limited to 64 concurrent mutations.")).toBe(true);
    // Convex's runtime failing before the function ran, as /cli/repo-lease relayed it (ct-111214, Dec 15).
    expect(isLoadShed(new Error("Selected isolate was not clean"))).toBe(true);
    expect(isLoadShed(new Error("Run r1 cannot lease o/r: neither its workspace nor any of your teams works on it."))).toBe(false);
    expect(isLoadShed(new Error("Too many requests"))).toBe(false);
    expect(isLoadShed(new Error("Unauthorized"))).toBe(false);
  });
});

describe("isWriteConflict", () => {
  test("both ways Convex says a write lost its race, as a CLI route relays them, and nothing else", () => {
    expect(isWriteConflict(new Error('Documents read from or written to the "repo_leases" table changed while this mutation was being run and on every subsequent retry. Another call to this mutation changed the document with ID "jh8jvvhp0vny5ww7zcmxex3avd8m5jh6". See https://docs.convex.dev/error#1'))).toBe(true);
    // The wording that ended `cast repo lease` with its place lost (Dec 15).
    expect(isWriteConflict(new Error("Data read or written in this mutation changed while it was being run. Consider reducing the amount of data read by using indexed queries with selective index range expressions (https://docs.convex.dev/database/indexes/)."))).toBe(true);
    expect(isWriteConflict('{"code":"OptimisticConcurrencyControlFailure"}')).toBe(true);
    expect(isWriteConflict(new Error("Run r1 cannot lease o/r: neither its workspace nor any of your teams works on it."))).toBe(false);
    expect(isWriteConflict(new Error("The file changed while it was being uploaded"))).toBe(false);
  });
});

describe("cliSearchRequest", () => {
  // Mock keyed off the request body (not call counts) so cliFetchRead's
  // internal 5xx retry doesn't skew the assertions.
  const mockSearch = (handler: (body: any) => Response) => {
    const bodies: any[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string);
      bodies.push(body);
      return handler(body);
    }) as unknown as typeof fetch;
    return bodies;
  };

  test("returns the primary result untouched on success", async () => {
    const bodies = mockSearch(() =>
      Response.json({ total_matches: 3, conversations: [{ id: "a" }] }));
    const result = await cliSearchRequest("https://x", { api_token: "t", query: "q" });
    expect(result.total_matches).toBe(3);
    expect(result.content_search_error).toBeUndefined();
    expect(bodies.every((b) => !b.titles_only)).toBe(true);
  });

  test("falls back to titles_only when the backend dies on the content search", async () => {
    mockSearch((body) => body.titles_only
      ? Response.json({ total_matches: 0, conversations: [{ id: "a", title_match: true }], titles_only: true })
      : Response.json({ error: "Internal error", details: "request timed out" }, { status: 500 }));
    const result = await cliSearchRequest("https://x", { api_token: "t", query: "green" });
    expect(result.titles_only).toBe(true);
    expect(result.conversations).toHaveLength(1);
    expect(result.content_search_error).toBe("request timed out");
  });

  test("falls back to titles_only on a transport failure", async () => {
    mockSearch((body) => {
      if (body.titles_only) return Response.json({ conversations: [], titles_only: true });
      throw timeoutError();
    });
    const result = await cliSearchRequest("https://x", { api_token: "t", query: "green" });
    expect(result.titles_only).toBe(true);
    expect(result.content_search_error).toMatch(/timed out/);
  });

  test("returns the original error when the fallback also fails", async () => {
    mockSearch(() => Response.json({ error: "Internal error", details: "down" }, { status: 500 }));
    const result = await cliSearchRequest("https://x", { api_token: "t", query: "green" });
    expect(result.error).toBe("Internal error");
    expect(result.titles_only).toBeUndefined();
  });

  test("rethrows a transport failure when the fallback also throws", async () => {
    mockSearch(() => { throw timeoutError(); });
    await expect(cliSearchRequest("https://x", { api_token: "t", query: "green" }))
      .rejects.toThrow(/timed out/);
  });

  test("does not fall back on validation/auth errors", async () => {
    const bodies = mockSearch(() =>
      Response.json({ error: "Unauthorized" }, { status: 401 }));
    const result = await cliSearchRequest("https://x", { api_token: "t", query: "q" });
    expect(result.error).toBe("Unauthorized");
    expect(bodies).toHaveLength(1);
  });

  test("does not fall back again when the caller already asked for titles_only", async () => {
    const bodies = mockSearch(() =>
      Response.json({ error: "Internal error" }, { status: 500 }));
    const result = await cliSearchRequest("https://x", { api_token: "t", query: "q", titles_only: true });
    expect(result.error).toBe("Internal error");
    expect(bodies.every((b) => b.titles_only)).toBe(true);
  });
});

describe("a slow backend", () => {
  test("one stderr line says the CLI is waiting, and none when the answer is quick", async () => {
    const { WAIT_NOTE_MS } = await import("./cliHttp");
    expect(WAIT_NOTE_MS).toBeLessThanOrEqual(15_000);
    const writes: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => (writes.push(String(chunk)), true)) as typeof process.stderr.write;
    try {
      globalThis.fetch = (async () => new Response("{}")) as unknown as typeof fetch;
      await cliFetch("https://x/cli/read", { method: "POST" });
      expect(writes.join("")).not.toContain("waiting on the codecast backend");
    } finally {
      process.stderr.write = realWrite;
    }
  });
});

describe("nonJsonError", () => {
  test("a gateway 502 says what happened and what to do, never a bare status", async () => {
    const { nonJsonError } = await import("./castApi");
    const m = nonJsonError("/cli/sessions/state/set", 502, "");
    expect(m).toContain("not answering (HTTP 502");
    expect(m).toContain("nothing was saved");
    expect(m).toContain("Retry in a minute");
    expect(nonJsonError("/cli/x", 504, "<html>Gateway Timeout</html>")).toContain("read it back");
    expect(nonJsonError("/cli/x", 504, "", { read: true })).not.toContain("read it back");
    expect(nonJsonError("/cli/x", 500, "<html><body>boom</body></html>")).toBe("API error (500): boom. Retry in a minute.");
    expect(nonJsonError("/cli/x", 404, "<html>")).toContain("no /cli/x route");
  });
});

describe("a gateway's empty answer", () => {
  test("cast search and cast read say the backend is not answering, never 'Unexpected end of JSON input'", async () => {
    globalThis.fetch = (async () => new Response("", { status: 502 })) as unknown as typeof fetch;
    const search = await cliSearchRequest("https://x", { query: "q" }).catch((e: Error) => e.message);
    expect(search).toContain("not answering (HTTP 502");
    expect(search).toContain("nothing was read");

    const read = await (await cliFetchRead("https://x/cli/read", { method: "POST" }, { retries: 0 })).json().catch((e: Error) => e.message);
    expect(read).toContain("not answering (HTTP 502");
  }, 30_000);

  test("a failed answer that is JSON still parses, and a write says nothing was saved", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 })) as unknown as typeof fetch;
    expect(await (await cliFetch("https://x/cli/spawn", { method: "POST" })).json()).toEqual({ error: "Unauthorized" });

    globalThis.fetch = (async () => new Response("<html>bad gateway</html>", { status: 503 })) as unknown as typeof fetch;
    const write = await (await cliFetch("https://x/cli/spawn", { method: "POST" })).json().catch((e: Error) => e.message);
    expect(write).toContain("nothing was saved");
  });
});
