import { afterAll, describe, expect, test } from "bun:test";
import { wellFormedJsonBody } from "./wireWellFormed.js";
import { SyncService } from "./syncService.js";

// What serde_json (the backend's args parser) refuses: a \udXXX escape that is
// not half of a high+low pair.
const LONE = /(?<!\\)(?:\\\\)*\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f])|(?<!\\ud[89ab][0-9a-f]{2})(?<!\\)(?:\\\\)*\\ud[c-f][0-9a-f]{2}/i;

describe("wellFormedJsonBody", () => {
  test("replaces a lone high or low surrogate escape with U+FFFD", () => {
    const body = JSON.stringify({ a: "cut 😀".slice(0, 5), b: "\udc00x" });
    expect(LONE.test(body)).toBe(true);
    const fixed = wellFormedJsonBody(body);
    expect(LONE.test(fixed)).toBe(false);
    expect(JSON.parse(fixed)).toEqual({ a: "cut �", b: "�x" });
  });

  test("leaves paired emoji, escaped backslashes and clean bodies alone", () => {
    const clean = JSON.stringify({ a: "ok 😀", b: "literal \\ud800 text", c: "\\\\" });
    expect(wellFormedJsonBody(clean)).toBe(clean);
  });

  test("an escaped backslash before a lone half still gets the half replaced", () => {
    const body = JSON.stringify({ a: "\\" + "\ud800" });
    expect(JSON.parse(wellFormedJsonBody(body))).toEqual({ a: "\\�" });
  });
});

describe("SyncService wire", () => {
  let received = "";
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      received = await req.text();
      return Response.json({ status: "success", value: null, logLines: [] });
    },
  });
  afterAll(() => server.stop(true));

  test("a message holding half an emoji reaches the backend as parseable args", async () => {
    const svc = new SyncService({ convexUrl: `http://localhost:${server.port}`, userId: "u", authToken: "t" } as any);
    await (svc as any).mutate("messages:addMessages", {
      conversation_id: "c",
      messages: [{ role: "assistant", content: "done 🎉".slice(0, 6) }],
    });
    expect(received.length).toBeGreaterThan(0);
    expect(LONE.test(received)).toBe(false);
    expect(JSON.parse(received).args[0].messages[0].content).toBe("done �");
  });
});
