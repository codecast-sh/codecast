// A new version of a published page carries the publisher's one-line note on
// what changed (cast publish -m), and the page's history and diff show it.
// Runs the real publish and serve routes under convex-test.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

async function setup() {
  const t = convexTest(schema, allModules);
  const secret = "bound_note";
  await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada", email: "ada@x.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(secret), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev-1" } as any);
    await ctx.db.insert("devices", { user_id: user, device_id: "dev-1", label: "mac", platform: "darwin", last_seen: 1 } as any);
  });
  return { t, api_token: presentToken(secret, "dev-1") };
}

async function publish(t: any, api_token: string, content: string, extra: Record<string, unknown> = {}) {
  const res = await t.fetch("/cli/artifacts/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token, title: "Report", content, source_path: "/w/report.html", ...extra }),
  });
  return { status: res.status, body: await res.json() };
}

const serve = async (t: any, slug: string, query: string) => (await t.fetch(`/cli/a/${slug}${query}`, { method: "GET" })).text();

describe("version notes", () => {
  test("a republish that changes content needs a note; the note lands in history, meta and the diff", async () => {
    const { t, api_token } = await setup();
    const first = await publish(t, api_token, "<h1>one</h1>", { note: "" });
    expect(first.status).toBe(200);
    const slug = first.body.slug as string;

    const refused = await publish(t, api_token, "<h1>two</h1>", { note: "  " });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain('-m "what changed"');

    const same = await publish(t, api_token, "<h1>one</h1>", { note: "" });
    expect(same.body).toMatchObject({ unchanged: true, version: 1 });

    const second = await publish(t, api_token, "<h1>two</h1>", { note: "Retitle\n  the   header" });
    expect(second.body.version).toBe(2);
    const third = await publish(t, api_token, "<h1>three</h1>", { note: "Add a third row" });
    expect(third.body.version).toBe(3);

    const meta = JSON.parse(await serve(t, slug, "?meta=1"));
    expect(meta.versions.map((v: any) => [v.version, v.note])).toEqual([
      [3, "Add a third row"],
      [2, "Retitle the header"],
      [1, null],
    ]);

    const diff = await serve(t, slug, "?diff=1..3");
    expect(diff).toContain("Retitle the header");
    expect(diff).toContain("Add a third row");
    expect(await serve(t, slug, "?diff=2..3")).not.toContain("Retitle the header");
  });

  test("callers that send no note field (older CLIs, programmatic publishers) still republish", async () => {
    const { t, api_token } = await setup();
    await publish(t, api_token, "<h1>one</h1>");
    const next = await publish(t, api_token, "<h1>two</h1>");
    expect(next.status).toBe(200);
    expect(next.body.version).toBe(2);
  });
});
