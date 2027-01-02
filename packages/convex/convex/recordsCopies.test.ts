// The counts about machines kept for their records that a daemon's beat carries (lib/recordsCopies.ts).
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { CODECAST_EVENTS } from "@codecast/shared/analytics";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { readRecordsCopies, reportRecordsCopies } from "./lib/recordsCopies";

test("only the three known fields, as whole numbers up to the limit", () => {
  expect(readRecordsCopies({ renewed: 2, refused: 10_000, unread: 1, host: "box", path: "/x" })).toEqual({ renewed: 2, refused: 10_000, unread: 1 });
  expect(readRecordsCopies({ renewed: 3, refused: -1, unread: 1.5 })).toEqual({ renewed: 3, refused: 0, unread: 0 });
  for (const bad of [undefined, null, 5, "renewed", [], {}, { renewed: 0, refused: 0, unread: 0 }, { renewed: "2" }, { refused: 10_001 }, { unread: Infinity }]) {
    expect(readRecordsCopies(bad)).toBeNull();
  }
  expect(Object.keys(CODECAST_EVENTS.records_machine_copies).sort()).toEqual(["refused", "renewed", "unread"]);
});

test("one event with the numbers alone; none when all are 0 or the person turned telemetry off", async () => {
  const sent: unknown[] = [];
  const send = async (event: string, properties: Record<string, unknown>) => { sent.push([event, properties]); };
  await reportRecordsCopies({ renewed: 0, refused: 0, unread: 0 }, false, send);
  await reportRecordsCopies({ renewed: 1, refused: 4, unread: 0 }, true, send);
  expect(sent).toEqual([]);
  await reportRecordsCopies({ renewed: 1, refused: 4, unread: 0, device_id: "d" }, false, send);
  expect(sent).toEqual([["records_machine_copies", { renewed: 1, refused: 4, unread: 0 }]]);
});

test("a service that never answers holds the beat no longer than the wait, and one that fails changes nothing", async () => {
  const counts = { renewed: 1, refused: 0, unread: 0 };
  // Settles at all only because the wait is bounded: this send never does.
  await reportRecordsCopies(counts, false, () => new Promise<void>(() => {}), 20);
  await reportRecordsCopies(counts, false, async () => { throw new Error("down"); });
  await reportRecordsCopies(counts, false, () => { throw new Error("down at once"); });
});

test("the beat lands and is answered whatever the counts hold", async () => {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "U" });
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken("laptop-token"), name: "cli", created_at: 1, last_used_at: 1 });
  });
  for (const records_copies of [{ renewed: 1, refused: 2, unread: 0 }, { renewed: "many" }, "junk", undefined]) {
    const response = await t.fetch("/cli/heartbeat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ api_token: "laptop-token", version: "9.9.9", platform: "darwin", pid: 1, device_id: "laptop-1234", records_copies }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty("error");
  }
  expect(await t.run((ctx) => ctx.db.query("devices").first())).toMatchObject({ device_id: "laptop-1234" });
});
