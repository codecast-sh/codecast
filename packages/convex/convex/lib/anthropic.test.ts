import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { anthropicBody, callModel, CHEAP_MODEL, createBatch, forwardMessages, getBatch, modelCost, STRONG_MODEL, type SurfaceRequest } from "./anthropic";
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
