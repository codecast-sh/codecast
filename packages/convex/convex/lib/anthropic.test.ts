import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { anthropicBody, callModel, callModelMetered, CHEAP_MODEL, createBatch, fallsOver, forwardMessages, getBatch, modelCost, openRouterModel, postMessages, STRONG_MODEL, type SurfaceRequest } from "./anthropic";
import { NO_TEAM_CONTENT_GATE } from "./vendorGuard";

// Bodies recorded from callModel before it built them through anthropicBody.
// Byte identity with these strings is the contract: the evals replay
// anthropicBody, so any drift here means the evals measure a prompt prod
// never sends.
const CASES: Array<{ args: Omit<Parameters<typeof callModel>[0], "gate">; request: SurfaceRequest; golden: string }> = [
  {
    args: { prompt: 'Name this session.\nLine two with "quotes".', max_tokens: 200, label: "a" },
    request: { model: CHEAP_MODEL, prompt: 'Name this session.\nLine two with "quotes".', max_tokens: 200 },
    golden:
      '{"model":"claude-haiku-5-5","max_tokens":200,"thinking":{"type":"disabled"},"messages":[{"role":"user","content":"Name this session.\\nLine two with \\"quotes\\"."}]}',
  },
  {
    args: { prompt: "Answer from the sessions.", system: "You answer questions.", max_tokens: 1500, model: "claude-sonnet-5-5", label: "b" },
    request: { model: "claude-sonnet-5-5", system: "You answer questions.", prompt: "Answer from the sessions.", max_tokens: 1500 },
    golden:
      '{"model":"claude-sonnet-5-5","max_tokens":1500,"system":"You answer questions.","messages":[{"role":"user","content":"Answer from the sessions."}]}',
  },
  {
    args: { prompt: "Brief the next session.", system: "Be brief.", max_tokens: 1200, label: "c" },
    request: { model: CHEAP_MODEL, system: "Be brief.", prompt: "Brief the next session.", max_tokens: 1200 },
    golden:
      '{"model":"claude-haiku-5-5","max_tokens":1200,"thinking":{"type":"disabled"},"system":"Be brief.","messages":[{"role":"user","content":"Brief the next session."}]}',
  },
  {
    // Naming an effort is how a request on the cheap model asks it to think.
    args: { prompt: "Who acts next?", max_tokens: 4000, effort: "low", label: "e" },
    request: { model: CHEAP_MODEL, prompt: "Who acts next?", max_tokens: 4000, effort: "low" },
    golden: '{"model":"claude-haiku-5-5","max_tokens":4000,"messages":[{"role":"user","content":"Who acts next?"}],"output_config":{"effort":"low"}}',
  },
  {
    // An answer of a fixed shape is generated under its schema (structured outputs).
    args: { prompt: "Ground this.", max_tokens: 2000, model: "claude-sonnet-5-5", output_schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false }, label: "d" },
    request: { model: "claude-sonnet-5-5", prompt: "Ground this.", max_tokens: 2000, output_schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false } },
    golden:
      '{"model":"claude-sonnet-5-5","max_tokens":2000,"messages":[{"role":"user","content":"Ground this."}],"output_config":{"format":{"type":"json_schema","schema":{"type":"object","properties":{"a":{"type":"string"}},"required":["a"],"additionalProperties":false}}}}',
  },
];

describe("anthropicBody", () => {
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  let sent: string[];

  beforeEach(() => {
    sent = [];
    process.env.ANTHROPIC_API_KEY = "test-key";
    globalThis.fetch = (async (_url: unknown, init: { body: string }) => {
      sent.push(init.body);
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }));
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  });

  for (const [i, c] of CASES.entries()) {
    test(`case ${i + 1}: callModel still sends the recorded body`, async () => {
      expect(await callModel({ ...c.args, gate: NO_TEAM_CONTENT_GATE })).not.toBeNull();
      expect(sent).toEqual([c.golden]);
    });

    test(`case ${i + 1}: anthropicBody stringifies to the recorded body`, () => {
      expect(JSON.stringify(anthropicBody(c.request))).toBe(c.golden);
    });
  }

  test("effort rides in output_config beside the schema", () => {
    expect(JSON.stringify(anthropicBody({ model: "claude-sonnet-5-5", prompt: "p", max_tokens: 10, effort: "low", output_schema: { type: "object" } }))).toBe(
      '{"model":"claude-sonnet-5-5","max_tokens":10,"messages":[{"role":"user","content":"p"}],"output_config":{"format":{"type":"json_schema","schema":{"type":"object"}},"effort":"low"}}',
    );
    expect(JSON.stringify(anthropicBody({ model: "claude-sonnet-5-5", prompt: "p", max_tokens: 10, effort: "high" }))).toBe(
      '{"model":"claude-sonnet-5-5","max_tokens":10,"messages":[{"role":"user","content":"p"}],"output_config":{"effort":"high"}}',
    );
  });

  test("the cheap model is sent no temperature and no thinking", () => {
    // It refuses any temperature, and thinking would spend the reply's max_tokens.
    expect(JSON.stringify(anthropicBody({ model: CHEAP_MODEL, prompt: "p", max_tokens: 1200 }))).toBe(
      '{"model":"claude-haiku-5-5","max_tokens":1200,"thinking":{"type":"disabled"},"messages":[{"role":"user","content":"p"}]}',
    );
  });
});

describe("deployment overrides", () => {
  const OVERRIDES = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CODECAST_CHEAP_MODEL", "CODECAST_STRONG_MODEL"];
  const realFetch = globalThis.fetch;
  const saved = Object.fromEntries(OVERRIDES.map((k) => [k, process.env[k]]));
  let sent: Array<{ url: string; body?: string }>;

  beforeEach(() => {
    sent = [];
    for (const k of OVERRIDES) delete process.env[k];
    process.env.ANTHROPIC_API_KEY = "test-key";
    globalThis.fetch = (async (url: unknown, init?: { body?: string }) => {
      sent.push({ url: String(url), body: typeof init?.body === "string" ? init.body : undefined });
      return new Response(JSON.stringify({ id: "b1", processing_status: "ended", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }));
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of OVERRIDES) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  test("without them every call goes to api.anthropic.com under today's models", async () => {
    await callModel({ prompt: "p", max_tokens: 10, label: "t", gate: NO_TEAM_CONTENT_GATE });
    expect(sent.map((c) => c.url)).toEqual(["https://api.anthropic.com/v1/messages"]);
    expect(JSON.parse(sent[0].body!).model).toBe(CHEAP_MODEL);
    expect(anthropicBody({ model: STRONG_MODEL, prompt: "p", max_tokens: 10 }).model).toBe(STRONG_MODEL);
  });

  test("ANTHROPIC_BASE_URL moves every request, the forwarded route and batches included", async () => {
    process.env.ANTHROPIC_BASE_URL = "https://gateway.example/anthropic/";
    await callModel({ prompt: "p", max_tokens: 10, label: "t", gate: NO_TEAM_CONTENT_GATE });
    await forwardMessages("/v1/messages?beta=true", new Headers(), new ArrayBuffer(0));
    await createBatch(NO_TEAM_CONTENT_GATE, [{ custom_id: "a", req: { model: CHEAP_MODEL, prompt: "p", max_tokens: 1 } }]);
    await getBatch("b1");
    expect(sent.map((c) => c.url)).toEqual([
      "https://gateway.example/anthropic/v1/messages",
      "https://gateway.example/anthropic/v1/messages?beta=true",
      "https://gateway.example/anthropic/v1/messages/batches",
      "https://gateway.example/anthropic/v1/messages/batches/b1",
    ]);
  });

  test("CODECAST_CHEAP_MODEL and CODECAST_STRONG_MODEL replace their tier, and the cheap tier still runs without thinking", async () => {
    process.env.CODECAST_CHEAP_MODEL = "gateway-cheap";
    process.env.CODECAST_STRONG_MODEL = "gateway-strong";
    await callModel({ prompt: "p", max_tokens: 10, label: "t", gate: NO_TEAM_CONTENT_GATE });
    expect(JSON.parse(sent[0].body!)).toMatchObject({ model: "gateway-cheap", thinking: { type: "disabled" } });
    expect(anthropicBody({ model: STRONG_MODEL, prompt: "p", max_tokens: 10 }).model).toBe("gateway-strong");
    expect(anthropicBody({ model: "claude-opus-5-5", prompt: "p", max_tokens: 10 }).model).toBe("claude-opus-5-5");
    await createBatch(NO_TEAM_CONTENT_GATE, [{ custom_id: "a", req: { model: STRONG_MODEL, prompt: "p", max_tokens: 1 } }]);
    expect(JSON.parse(sent[1].body!).requests[0].params.model).toBe("gateway-strong");
  });

  test("a usage is priced on the model that ran, so a cap never undercounts an override", () => {
    const usage = { input_tokens: 1_000_000, output_tokens: 1_000_000 };
    const cheap = modelCost(CHEAP_MODEL, usage);
    process.env.CODECAST_CHEAP_MODEL = "a-model-the-price-table-does-not-list";
    expect(modelCost(CHEAP_MODEL, usage)).toBeGreaterThan(cheap);
  });
});

describe("OpenRouter fallback", () => {
  const realFetch = globalThis.fetch;
  const saved = { anthropic: process.env.ANTHROPIC_API_KEY, openrouter: process.env.OPENROUTER_API_KEY };
  const CREDIT = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } });
  const REPLY = JSON.stringify({ type: "message", content: [{ type: "text", text: '{"title":"Fix flaky login test"}' }], stop_reason: "end_turn", usage: { input_tokens: 40, output_tokens: 9 } });
  let calls: Array<{ url: string; headers: Record<string, string>; body: any }>;
  let anthropicAnswer: () => Response;
  let openRouterAnswer: () => Response;

  beforeEach(() => {
    calls = [];
    process.env.ANTHROPIC_API_KEY = "test-anthropic";
    process.env.OPENROUTER_API_KEY = "test-openrouter";
    anthropicAnswer = () => new Response(CREDIT, { status: 400 });
    openRouterAnswer = () => new Response(REPLY, { status: 200 });
    globalThis.fetch = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return String(url).startsWith("https://openrouter.ai/") ? openRouterAnswer() : anthropicAnswer();
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const [k, name] of [["anthropic", "ANTHROPIC_API_KEY"], ["openrouter", "OPENROUTER_API_KEY"]] as const) {
      if (saved[k] === undefined) delete process.env[name];
      else process.env[name] = saved[k];
    }
  });

  test("Anthropic out of credit: the call succeeds through OpenRouter with the system prompt cached", async () => {
    const reply = await callModel({ system: "You title sessions.", prompt: "Name this session.", max_tokens: 200, label: "t", gate: NO_TEAM_CONTENT_GATE });
    expect(reply?.text).toBe('{"title":"Fix flaky login test"}');
    expect(reply?.usage).toEqual({ input_tokens: 40, output_tokens: 9 });
    expect(calls.map((c) => c.url)).toEqual(["https://api.anthropic.com/v1/messages", "https://openrouter.ai/api/v1/messages"]);
    const fallback = calls[1];
    expect(fallback.headers.Authorization).toBe("Bearer test-openrouter");
    expect(fallback.body.model).toBe("anthropic/claude-haiku-5.5");
    expect(fallback.body.system).toEqual([{ type: "text", text: "You title sessions.", cache_control: { type: "ephemeral" } }]);
    // Everything else is the body Anthropic was sent.
    expect({ ...fallback.body, model: undefined, system: undefined }).toEqual({ ...calls[0].body, model: undefined, system: undefined });
  });

  test("a raw postMessages caller reads OpenRouter's answer as an Anthropic message", async () => {
    const response = await postMessages({ model: "claude-sonnet-5-5", prompt: "p", max_tokens: 10 }, { gate: NO_TEAM_CONTENT_GATE });
    expect(response?.ok).toBe(true);
    expect((await response!.json()).content[0].text).toBe('{"title":"Fix flaky login test"}');
    expect(calls[1].body.model).toBe("anthropic/claude-sonnet-5.5");
  });

  test("overloaded and billing refusals fall over; a bad request does not", () => {
    expect(fallsOver(529, JSON.stringify({ error: { type: "overloaded_error", message: "Overloaded" } }))).toBe(true);
    expect(fallsOver(400, JSON.stringify({ error: { type: "billing_error", message: "x" } }))).toBe(true);
    expect(fallsOver(400, CREDIT)).toBe(true);
    expect(fallsOver(400, JSON.stringify({ error: { type: "invalid_request_error", message: "max_tokens: too large" } }))).toBe(false);
    expect(fallsOver(401, JSON.stringify({ error: { type: "authentication_error", message: "invalid x-api-key" } }))).toBe(false);
  });

  test("a bad request goes to Anthropic only, and its caller reads the refusal", async () => {
    anthropicAnswer = () => new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "bad" } }), { status: 400 });
    const call = await callModelMetered({ prompt: "p", max_tokens: 10, label: "t", gate: NO_TEAM_CONTENT_GATE });
    expect(call.reply).toBeNull();
    expect(call.error).toBe("the model API answered 400: bad");
    expect(calls).toHaveLength(1);
  });

  test("without an OpenRouter key, or with the evals' own key, nothing falls over", async () => {
    delete process.env.OPENROUTER_API_KEY;
    expect(await callModel({ prompt: "p", max_tokens: 10, label: "t", gate: NO_TEAM_CONTENT_GATE })).toBeNull();
    process.env.OPENROUTER_API_KEY = "test-openrouter";
    const response = await postMessages({ model: CHEAP_MODEL, prompt: "p", max_tokens: 10 }, { apiKey: "evals-key" });
    expect(response?.status).toBe(400);
    expect(calls.every((c) => c.url.startsWith("https://api.anthropic.com/"))).toBe(true);
  });

  test("a fallback with no readable answer hands back Anthropic's refusal instead of throwing", async () => {
    openRouterAnswer = () => new Response("", { status: 200 });
    const call = await callModelMetered({ prompt: "p", max_tokens: 10, label: "t", gate: NO_TEAM_CONTENT_GATE });
    expect(call.reply).toBeNull();
    expect(call.error).toContain("credit balance is too low");
  });

  test("one time limit covers the first try and the OpenRouter retry together", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    globalThis.fetch = (async (_url: string, init: { signal?: AbortSignal }) => {
      signals.push(init.signal);
      if (signals.length === 1) {
        await new Promise((r) => setTimeout(r, 150));
        return new Response(CREDIT, { status: 400 });
      }
      return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    }) as unknown as typeof fetch;
    const started = Date.now();
    const call = await callModelMetered({ prompt: "p", max_tokens: 10, label: "t", timeout_ms: 300, gate: NO_TEAM_CONTENT_GATE });
    // Two limits, one each, would end at 450 ms or later.
    expect(Date.now() - started).toBeLessThan(440);
    expect(call).toMatchObject({ reply: null, error: "the model call timed out", transient: true });
    expect(signals).toHaveLength(2);
    expect(signals[1]).toBe(signals[0]!);
  });

  test("an answer that stops halfway ends at the limit", async () => {
    globalThis.fetch = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"content":[')); } }))) as unknown as typeof fetch;
    const call = await callModelMetered({ prompt: "p", max_tokens: 10, label: "t", timeout_ms: 50, gate: NO_TEAM_CONTENT_GATE });
    expect(call).toMatchObject({ reply: null, error: "the model call timed out", transient: true });
    await expect(postMessages({ model: CHEAP_MODEL, prompt: "p", max_tokens: 10 }, { timeout_ms: 50, gate: NO_TEAM_CONTENT_GATE })).rejects.toThrow("no answer within");
  });

  test("a caller's own signal ends a call sooner and never lifts its limit, even when the request ignores both", async () => {
    let sent = 0;
    globalThis.fetch = (() => { sent++; return new Promise(() => {}); }) as unknown as typeof fetch;
    const ask = (signal: AbortSignal, timeout_ms: number) => postMessages({ model: CHEAP_MODEL, prompt: "p", max_tokens: 10 }, { signal, timeout_ms, gate: NO_TEAM_CONTENT_GATE });
    await expect(ask(new AbortController().signal, 30)).rejects.toThrow("no answer within");
    const own = new AbortController();
    setTimeout(() => own.abort(), 30);
    await expect(ask(own.signal, 60_000)).rejects.toThrow("stopped by its caller");
    expect(sent).toBe(2);
    await expect(ask(own.signal, 60_000)).rejects.toThrow("stopped by its caller");
    expect(sent).toBe(2);
  });

  test("a limit that runs out between the two tries never starts the second", async () => {
    // The Convex runtime ignores a signal that fired before the request began, so that request could hang.
    const gate = { ctx: { runQuery: async (_ref: unknown, args: { vendor: string }) => {
      if (args.vendor === "openrouter") await new Promise((r) => setTimeout(r, 120));
      return null;
    } }, scope: { workspace: "team:t" } };
    const call = await callModelMetered({ prompt: "p", max_tokens: 10, label: "t", timeout_ms: 40, gate });
    expect(call).toMatchObject({ reply: null, error: "the model call timed out" });
    expect(calls).toHaveLength(1);
  });

  test("content its team may not send to OpenRouter stays off it", async () => {
    const gate = { ctx: { runQuery: async (_ref: unknown, args: { vendor: string }) => (args.vendor === "openrouter" ? "AI features are off for Clinic: no BAA with OpenRouter yet." : null) }, scope: { workspace: "team:clinic" } };
    expect(await callModel({ prompt: "p", max_tokens: 10, label: "t", gate })).toBeNull();
    expect(calls).toHaveLength(1);
  });

  test("OpenRouter names Anthropic's models with dots", () => {
    expect(openRouterModel("claude-haiku-5-5")).toBe("anthropic/claude-haiku-5.5");
    expect(openRouterModel("claude-opus-4-8")).toBe("anthropic/claude-opus-4.8");
    expect(openRouterModel("claude-haiku-4-5-20251001")).toBe("anthropic/claude-haiku-4.5");
    expect(openRouterModel("anthropic/claude-opus-5.5")).toBe("anthropic/claude-opus-5.5");
  });
});
