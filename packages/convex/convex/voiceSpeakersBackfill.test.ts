import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";

test("voice naming turns on for teams that never chose, never for one that turned it off, and runs twice safely", async () => {
  const t = convexTest(schema, allModules);
  const [never, off, on] = await t.run(async (ctx) => [
    await ctx.db.insert("teams", { name: "A", invite_code: "AAAA1111", created_at: 1, features: { calls: true } } as any),
    await ctx.db.insert("teams", { name: "B", invite_code: "BBBB2222", created_at: 1, features: { voice_speakers: false } } as any),
    await ctx.db.insert("teams", { name: "C", invite_code: "CCCC3333", created_at: 1, features: { voice_speakers: true } } as any),
  ]);
  const dry: any = await t.mutation((internal as any).voiceSpeakersBackfill.run, {});
  expect(dry).toMatchObject({ dryRun: true, turned_on: 1, kept_off: 1, already_on: 1 });
  expect((await t.run((c) => c.db.get(never)))!.features).toEqual({ calls: true });
  await t.mutation((internal as any).voiceSpeakersBackfill.run, { dryRun: false });
  const features = await t.run(async (c) => Promise.all([never, off, on].map(async (id) => (await c.db.get(id))!.features)));
  expect(features).toEqual([{ calls: true, voice_speakers: true }, { voice_speakers: false }, { voice_speakers: true }]);
  const again: any = await t.mutation((internal as any).voiceSpeakersBackfill.run, { dryRun: false });
  expect(again).toMatchObject({ turned_on: 0, already_on: 2, kept_off: 1 });
});
