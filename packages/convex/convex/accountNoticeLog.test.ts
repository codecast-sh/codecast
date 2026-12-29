import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { purgeAccountPass } from "./accountDelete";

setDefaultTimeout(120_000);

test("a deleted account leaves the log; a row moves on to the next account with its address, or goes", async () => {
  const t = convexTest(schema, allModules);
  const { gone, mate, rows } = await t.run(async (ctx) => {
    const [gone, dead, mate] = await Promise.all(["a", "b", "c"].map((n) => ctx.db.insert("users", { email: `${n}@people.dev` } as any)));
    await ctx.db.delete(dead);
    const mail = (state: string, user_id: any, same_address: any[] = []) =>
      ctx.db.insert("account_notice_mails", { kind: "send", user_id, same_address, address_hash: `${state}-hash`, sum: "s", state, updated_at: 5 } as any);
    const rows = {
      waiting: await mail("queued", gone, [dead, mate]),
      sent: await mail("sent", gone, [mate]),
      alone: await mail("queued", gone),
      sentAlone: await mail("sent", gone),
      theirs: await mail("sent", mate, [gone]),
    };
    while (await purgeAccountPass(ctx as any, gone));
    return { gone, mate, rows };
  });
  const row = (id: any): Promise<any> => t.run((ctx) => ctx.db.get(id));
  expect(await row(rows.waiting)).toMatchObject({ user_id: mate, same_address: [], state: "queued", updated_at: 5 });
  expect(await row(rows.sent)).toMatchObject({ user_id: mate, same_address: [], state: "sent", updated_at: 5 });
  expect(await row(rows.alone)).toBeNull();
  expect(await row(rows.sentAlone)).toBeNull();
  expect(await row(rows.theirs)).toMatchObject({ user_id: mate, same_address: [] });
  expect(JSON.stringify(await t.run((ctx) => ctx.db.query("account_notice_mails").collect()))).not.toContain(gone);
});
