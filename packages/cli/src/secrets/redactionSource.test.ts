import { describe, expect, spyOn, test } from "bun:test";
import { digestKey, newDigestSalt, redactionDigests } from "@codecast/shared/contracts/valueDigest";
import { silentFor, vaultRedactionSource } from "./redactionSource.js";

const SITE = "https://backend.test";

/** A fake backend: answers the two redaction routes and counts calls to each. */
function backend(state: { version: string; values: Array<{ name: string; value: string }>; status?: number; down?: boolean }) {
  const calls = { version: 0, values: 0 };
  const fetch = (async (url: string) => {
    if (state.down) throw new TypeError("fetch failed");
    const route = url.slice(SITE.length);
    const status = state.status ?? 200;
    if (route === "/cli/vault/redaction-version") {
      calls.version++;
      return Response.json(status === 200 ? { version: state.version } : { error: "Unauthorized: sign in" }, { status });
    }
    if (route === "/cli/vault/redaction-values") {
      calls.values++;
      return Response.json({ version: state.version, values: state.values });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

function source(state: Parameters<typeof backend>[0]) {
  const { calls, fetch } = backend(state);
  const logs: string[] = [];
  const src = vaultRedactionSource({ endpoint: () => ({ siteUrl: SITE, apiToken: "tok" }), log: (l) => logs.push(l), fetch });
  return { src, calls, logs };
}

describe("vault redaction source", () => {
  test("while paused (a rejected token) no poll reaches the server and the held values stay", async () => {
    const { calls, fetch } = backend({ version: "v1", values: [{ name: "stripe", value: "sk_vault_kept_123456" }] });
    let paused = false;
    const src = vaultRedactionSource({ endpoint: () => ({ siteUrl: SITE, apiToken: "tok", paused }), fetch });
    expect(await src.refresh()).toBe(true);
    paused = true;
    for (let i = 0; i < 5; i++) expect(await src.refresh()).toBe(false);
    expect(calls).toEqual({ version: 1, values: 1 });
    expect(src.values().map((v) => v.value)).toEqual(["sk_vault_kept_123456"]);
    paused = false;
    await src.refresh();
    expect(calls).toEqual({ version: 2, values: 1 });
  });

  test("fetches values on first poll, refetches only when the version moves", async () => {
    const state = { version: "team:a=1", values: [{ name: "stripe", value: "sk_vault_9f8e7d6c5b4a" }] };
    const { src, calls } = source(state);

    expect(await src.refresh()).toBe(true);
    expect(src.values()).toEqual([{ name: "stripe", value: "sk_vault_9f8e7d6c5b4a" }]);
    expect(calls).toEqual({ version: 1, values: 1 });

    expect(await src.refresh()).toBe(false);
    expect(calls).toEqual({ version: 2, values: 1 });

    state.version = "team:a=2";
    state.values = [{ name: "stripe", value: "sk_vault_rotated_000111" }];
    expect(await src.refresh()).toBe(true);
    expect(calls).toEqual({ version: 3, values: 2 });
    expect(src.values().map((v) => v.value)).toEqual(["sk_vault_rotated_000111"]);
  });

  test("refreshes made while a poll runs share one more poll after it, never a poll each", async () => {
    const { src, calls } = source({ version: "v1", values: [] });
    await Promise.all([src.refresh(), src.refresh(), src.refresh()]);
    expect(calls).toEqual({ version: 2, values: 1 });
  });

  test("a refresh asked mid-poll sees a value rotated after that poll read the version", async () => {
    const state = { version: "v1", values: [{ name: "stripe", value: "sk_vault_old_000111" }] };
    const { fetch } = backend(state);
    let releaseVersion = () => {};
    let stallNextVersion = false;
    const slow = (async (url: string, init?: RequestInit) => {
      const res = await fetch(url, init);
      // The tick's poll reads the old version, then stalls before it returns.
      if (url.endsWith("/redaction-version") && stallNextVersion) {
        stallNextVersion = false;
        await new Promise<void>((r) => (releaseVersion = r));
      }
      return res;
    }) as unknown as typeof globalThis.fetch;
    const src = vaultRedactionSource({ endpoint: () => ({ siteUrl: SITE, apiToken: "tok" }), fetch: slow });
    await src.refresh();
    stallNextVersion = true;
    const tick = src.refresh();
    await Bun.sleep(0);
    // Rotated, then read by `cast vault get`, which asks the daemon to refresh while the tick still runs.
    state.version = "v2";
    state.values = [{ name: "stripe", value: "sk_vault_new_999888" }];
    const read = src.refresh();
    releaseVersion();
    expect(await tick).toBe(false);
    expect(await read).toBe(true);
    expect(src.values().map((v) => v.value)).toEqual(["sk_vault_new_999888"]);
  });

  test("a network failure keeps the last good set; a refused token clears it", async () => {
    const state: Parameters<typeof backend>[0] = { version: "v1", values: [{ name: "db", value: "dbPassword-7731xyz" }] };
    const { src } = source(state);
    await src.refresh();

    state.down = true;
    expect(await src.refresh()).toBe(false);
    expect(src.values()).toHaveLength(1);

    state.down = false;
    state.status = 401;
    expect(await src.refresh()).toBe(true);
    expect(src.values()).toEqual([]);

    // Signed back in: the version is unknown again, so values are refetched.
    state.status = 200;
    expect(await src.refresh()).toBe(true);
    expect(src.values()).toHaveLength(1);
  });

  test("signed out clears the set", async () => {
    const { fetch } = backend({ version: "v1", values: [{ name: "db", value: "dbPassword-7731xyz" }] });
    let signedIn = true;
    const src = vaultRedactionSource({ endpoint: () => (signedIn ? { siteUrl: SITE, apiToken: "tok" } : null), fetch });
    await src.refresh();
    signedIn = false;
    expect(await src.refresh()).toBe(true);
    expect(src.values()).toEqual([]);
  });

  test("log lines name counts, never a value", async () => {
    const secret = "never-log-me-Qw7731xyz";
    const state: Parameters<typeof backend>[0] = { version: "v1", values: [{ name: "a", value: secret }, { name: "a", value: "second-Value-889900" }] };
    const { src, logs } = source(state);
    await src.refresh();
    state.down = true;
    await src.refresh();
    state.down = false;
    state.status = 403;
    await src.refresh();
    expect(logs[0]).toBe("[VAULT-REDACTION] 2 values from 1 secrets");
    expect(logs.length).toBe(3);
    for (const line of logs) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain("second-Value-889900");
    }
  });
});

describe("the time a server gets to answer", () => {
  const freeze = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end); };

  test("a freeze of this process is not the server's silence", async () => {
    const quiet = silentFor(400);
    freeze(1_500);
    await Bun.sleep(50);
    expect(quiet.signal.aborted).toBe(false);
    quiet.stop();
  });

  test("a server that says nothing is given up on, one that keeps sending is not", async () => {
    const silent = silentFor(200);
    const sending = silentFor(200);
    const chunks = setInterval(sending.heard, 20);
    await new Promise<void>((r) => silent.signal.addEventListener("abort", () => r()));
    expect((silent.signal.reason as Error).name).toBe("TimeoutError");
    await Bun.sleep(300);
    expect(sending.signal.aborted).toBe(false);
    clearInterval(chunks);
    silent.stop();
    sending.stop();
  });
});

describe("the digests in pages", () => {
  const valueOf = (n: number) => `made-up-Pw-${n}-xq7731`;
  const page = (version: string, n: number, next?: unknown) => {
    const salt = newDigestSalt();
    return { version, salt, digests: [{ name: `s${n}`, value: redactionDigests(valueOf(n), digestKey(salt)) }], ...(next === undefined ? {} : { next }) };
  };
  /** A server that answers each ask for digests with the next of `answers`; `asked` holds what each ask said. */
  const paged = (answers: Array<unknown>) => {
    const asked: any[] = [];
    const server = { version: "v1" };
    const logs: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      if (url.endsWith("/redaction-version")) return Response.json({ version: server.version });
      asked.push(JSON.parse(String(init.body)));
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return Response.json(answer);
    }) as unknown as typeof globalThis.fetch;
    const src = vaultRedactionSource({ endpoint: () => ({ siteUrl: SITE, apiToken: "tok" }), log: (l) => logs.push(l), fetch });
    const holds = (n: number) => !!src.digests()?.find(`see ${valueOf(n)}`).length;
    return { src, asked, logs, holds, server };
  };

  test("each page is asked for where the last one ends, and the list holds them all", async () => {
    const from = "place-7";
    const { src, asked, holds } = paged([page("v1", 1, from), page("v1", 2, null)]);
    expect(await src.refresh()).toBe(true);
    expect(asked).toEqual([{ api_token: "tok", pages: true }, { api_token: "tok", pages: true, from }]);
    expect([holds(1), holds(2), holds(3), src.settled()]).toEqual([true, true, false, true]);
  });

  test("a server from before the pages is believed whole, also when it takes over between two pages", async () => {
    const old = paged([page("v1", 1)]);
    expect(await old.src.refresh()).toBe(true);
    expect([old.asked.length, old.holds(1)]).toEqual([1, true]);
    const mid = paged([page("v1", 1, "a"), page("v1", 2)]);
    expect(await mid.src.refresh()).toBe(true);
    expect([mid.holds(1), mid.holds(2)]).toEqual([false, true]);
  });

  test("the first list after a start is built at once, a later one around the process's other work", async () => {
    const { DigestMatcher } = await import("../digestMatcher.js");
    const inPieces = spyOn(DigestMatcher, "inPieces");
    try {
      const t = paged([page("v1", 1, "a"), page("v1", 2, null), page("v2", 3, null)]);
      expect(await t.src.refresh()).toBe(true);
      expect([inPieces.mock.calls.length, t.holds(1), t.holds(2)]).toEqual([0, true, true]);
      t.server.version = "v2";
      expect(await t.src.refresh()).toBe(true);
      expect([inPieces.mock.calls.length, t.holds(3)]).toEqual([1, true]);
    } finally { inPieces.mockRestore(); }
  });

  test("a page that fails leaves the list unread: nothing is settled, and the next poll asks again", async () => {
    const t = paged([page("v1", 1, "a"), new TypeError("fetch failed"), page("v1", 1, "a"), page("v1", 2, null)]);
    expect(await t.src.refresh()).toBe(false);
    expect([t.src.settled(), t.src.digests()]).toEqual([false, null]);
    expect(await t.src.refresh()).toBe(true);
    expect([t.src.settled(), t.holds(1), t.holds(2)]).toEqual([true, true, true]);
  });

  test("a list that changed between its pages still completes, and the next poll reads it again", async () => {
    const t = paged([page("v1", 1, "a"), page("v2", 2, null), page("v2", 3, null)]);
    expect(await t.src.refresh()).toBe(true);
    expect([t.src.settled(), t.holds(1), t.holds(2)]).toEqual([true, true, true]);
    t.server.version = "v2";
    expect(await t.src.refresh()).toBe(true);
    expect([t.asked.length, t.holds(3)]).toEqual([3, true]);
    expect(await t.src.refresh()).toBe(false);
  });
});
