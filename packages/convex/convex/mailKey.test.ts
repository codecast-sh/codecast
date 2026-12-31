import { afterEach, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

const real = globalThis.fetch;
const before = process.env.RESEND_API_KEY;
afterEach(() => {
  globalThis.fetch = real;
  before === undefined ? delete process.env.RESEND_API_KEY : (process.env.RESEND_API_KEY = before);
});

test("tells a key that only sends from one that reads, and lists nothing to do it", async () => {
  const t = convexTest(schema, allModules);
  const asked: string[] = [];
  const kind = async (status: number, body: unknown) => {
    globalThis.fetch = (async (url: any, init: any) => {
      asked.push(`${init.method ?? "GET"} ${url}`);
      return Response.json(body, { status });
    }) as any;
    return (await t.action(internal.mailKey.kind, {})).kind;
  };
  delete process.env.RESEND_API_KEY;
  expect(await kind(200, {})).toBe("not set");
  expect(asked).toEqual([]);
  process.env.RESEND_API_KEY = "an-invented-key";
  expect(await kind(401, { statusCode: 401, name: "restricted_api_key", message: "This API key is restricted to only send emails" })).toBe("sending");
  expect(await kind(404, { statusCode: 404, name: "not_found", message: "Domain not found" })).toBe("full");
  // A key that is gone, one that is not active, a limit, and a proxy's own page.
  for (const [status, body] of [[400, { name: "validation_error" }], [401, { name: "validation_error" }], [403, { name: "restricted_api_key" }], [404, "x"], [429, { name: "rate_limit_exceeded" }]] as const) expect(await kind(status, body)).toBe("unclear");
  expect(new Set(asked)).toEqual(new Set(["GET https://api.resend.com/domains/00000000-0000-0000-0000-000000000000"]));
});
