import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openaiFetch } from "./openai";
import { NO_TEAM_CONTENT_GATE } from "./vendorGuard";

describe("openaiFetch", () => {
  const ENV = ["OPENAI_API_KEY", "OPENAI_BASE_URL"];
  const realFetch = globalThis.fetch;
  const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  let sent: Array<{ url: string; auth: string | undefined }>;

  beforeEach(() => {
    sent = [];
    for (const k of ENV) delete process.env[k];
    process.env.OPENAI_API_KEY = "test-key";
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      return new Response("{}");
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("goes to api.openai.com when OPENAI_BASE_URL is unset", async () => {
    await openaiFetch(NO_TEAM_CONTENT_GATE, "/v1/embeddings", { method: "POST" });
    expect(sent).toEqual([{ url: "https://api.openai.com/v1/embeddings", auth: "Bearer test-key" }]);
  });

  test("OPENAI_BASE_URL names a gateway or regional endpoint, before the path's /v1", async () => {
    process.env.OPENAI_BASE_URL = "https://gateway.example/openai/";
    await openaiFetch(NO_TEAM_CONTENT_GATE, "/v1/embeddings", { method: "POST" });
    expect(sent).toEqual([{ url: "https://gateway.example/openai/v1/embeddings", auth: "Bearer test-key" }]);
  });

  test("a request nothing answers ends at its limit, and the caller's own signal ends it instead", async () => {
    globalThis.fetch = ((_url: unknown, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted by its caller", "AbortError"))))) as unknown as typeof fetch;
    await expect(openaiFetch(NO_TEAM_CONTENT_GATE, "/v1/embeddings", { method: "POST" }, { timeout_ms: 30 })).rejects.toThrow("no answer within");
    const own = new AbortController();
    setTimeout(() => own.abort(), 30);
    await expect(openaiFetch(NO_TEAM_CONTENT_GATE, "/v1/embeddings", { method: "POST", signal: own.signal })).rejects.toThrow("aborted by its caller");
  });

  test("sends nothing without a key", async () => {
    delete process.env.OPENAI_API_KEY;
    process.env.OPENAI_BASE_URL = "https://gateway.example";
    expect(await openaiFetch(NO_TEAM_CONTENT_GATE, "/v1/embeddings")).toBeNull();
    expect(sent).toEqual([]);
  });
});
