import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { purgeAccountPass } from "./accountDelete";
import { sha256Hex } from "./lib/hash";

setDefaultTimeout(120_000);

test("a deleted account leaves the log; a row stays with the accounts that still have its address, or goes", async () => {
  const t = convexTest(schema, allModules);
  const address_hash = await sha256Hex("a@people.dev");
  const { gone, mate, rows } = await t.run(async (ctx) => {
    const [gone, dead, moved, mate] = await Promise.all(["a", "a", "elsewhere", "A"].map((n) => ctx.db.insert("users", { email: `${n}@people.dev` } as any)));
    await ctx.db.delete(dead);
    const mail = (state: string, user_id: any, same_address: any[] = []) =>
      ctx.db.insert("account_notice_mails", { kind: "send", user_id, same_address, address_hash, sum: "s", state, updated_at: 5 } as any);
    const rows = {
      waiting: await mail("queued", gone, [dead, moved, mate]),
      sent: await mail("sent", gone, [mate]),
      alone: await mail("queued", gone),
      sentAlone: await mail("sent", gone),
      onlyMoved: await mail("sent", gone, [moved]),
      movedFirst: await mail("sent", moved, [gone]),
      theirs: await mail("sent", mate, [gone]),
    };
    while (await purgeAccountPass(ctx as any, gone));
    return { gone, mate, rows };
  });
  const row = (id: any): Promise<any> => t.run((ctx) => ctx.db.get(id));
  expect(await row(rows.waiting)).toMatchObject({ user_id: mate, same_address: [], state: "queued", updated_at: 5 });
  expect(await row(rows.sent)).toMatchObject({ user_id: mate, same_address: [], state: "sent", updated_at: 5 });
  for (const id of [rows.alone, rows.sentAlone, rows.onlyMoved, rows.movedFirst]) expect(await row(id)).toBeNull();
  expect(await row(rows.theirs)).toMatchObject({ user_id: mate, same_address: [] });
  expect(JSON.stringify(await t.run((ctx) => ctx.db.query("account_notice_mails").collect()))).not.toContain(gone);
});
