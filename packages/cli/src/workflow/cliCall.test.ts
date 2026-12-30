// A run watches the session it briefs, so its sends name that session exactly
// and are never passed on to a role's newer one (ct-122299).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cliCall } from "./cliCall.js";
import type { RunOptions } from "./runner.js";

const options = { convexSiteUrl: "https://convex.test", apiToken: "tok" } as RunOptions;
const send = { to: "jxseat1", from: "jxsendr", body: "fix these findings", wake: true };

describe("workflow/cliCall", () => {
  let origFetch: typeof fetch;
  let bodies: any[];
  let answer: (body: any) => Response;

  beforeEach(() => {
    origFetch = globalThis.fetch;
    bodies = [];
    answer = () => new Response(JSON.stringify({ message_id: "m1" }), { status: 200 });
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return answer(body);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = origFetch; });

  test("a message goes to exactly the session it names, still from the run's session", async () => {
    expect(await cliCall(options, "/cli/messages/send", send)).toEqual({ message_id: "m1" });
    expect(bodies).toEqual([{ api_token: "tok", ...send, exact: true }]);
  });

  test("no other route is told so", async () => {
    await cliCall(options, "/cli/messages/status", { to: "jxseat1" });
    expect(bodies).toEqual([{ api_token: "tok", to: "jxseat1" }]);
  });

  test("a server older than the word gets the message without it", async () => {
    answer = (body) => "exact" in body
      ? new Response(JSON.stringify({ code: "INVALID", error: "The server did not accept this request (Object contains extra field `exact` that is not in the validator.): update cast with `cast update`, or this server is behind your cast" }), { status: 400 })
      : new Response(JSON.stringify({ message_id: "m1" }), { status: 200 });
    expect(await cliCall(options, "/cli/messages/send", send)).toEqual({ message_id: "m1" });
    expect(bodies.map((b) => b.exact)).toEqual([true, undefined]);
  });

  test("any other refusal is not sent again", async () => {
    answer = () => new Response(JSON.stringify({ error: "Session jxseat1 has ended; the message was not sent" }), { status: 400 });
    const heard: string[] = [];
    expect(await cliCall(options, "/cli/messages/send", send, (why) => heard.push(why))).toBeNull();
    expect(bodies).toHaveLength(1);
    expect(heard[0]).toContain("has ended");
  });
});
