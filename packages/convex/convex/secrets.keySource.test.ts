import { expect, setDefaultTimeout, test } from "bun:test";
import { api, seed, useVaultTestEnv } from "./secrets.testkit";
import { arnOf, fakeKms, MASTER, OTHER_MASTER } from "./keyService.testkit";
import { forgetDataKeys } from "./lib/sealed";

setDefaultTimeout(60_000);
useVaultTestEnv();

for (const source of ["kms", "env", "legacy"]) {
  test(`an exposed KMS value stays marked until it changes after switching to ${source}`, async () => {
    const { t, as, ana, acme } = await seed();
    const kms = fakeKms();
    try {
      const payload = { value: "leaked-value-123456" };
      const create = async (name: string) => {
        const made = await as(ana).action(api.secrets.create, { name, kind: "key", payload, team_id: acme });
        await t.run(async (ctx: any) => ctx.db.patch(made.id, { exposed_at: 5 }));
        return made.id;
      };
      const same = await create("same");
      const changed = await create("changed");
      forgetDataKeys();
      if (source === "kms") {
        process.env.VAULT_KMS_KEY_ARN_PREVIOUS = arnOf(MASTER);
        process.env.VAULT_KMS_KEY_ARN = arnOf(OTHER_MASTER);
      } else {
        process.env.CONNECTION_SECRETS_KEY = "deployment-key-for-rollback";
        if (source === "env") process.env.VAULT_KEY_SOURCE = "env";
        else delete process.env.VAULT_KEY_SOURCE;
      }
      const exposure = async (id: string) => (await t.run(async (ctx: any) => ctx.db.get(id))).exposed_at;
      expect((await as(ana).action(api.secrets.rotate, { ref: "same", payload })).error).toBeUndefined();
      expect(await exposure(same)).toBe(5);
      expect((await as(ana).action(api.secrets.rotate, { ref: "changed", payload: { value: "replacement-123456" } })).error).toBeUndefined();
      expect(await exposure(changed)).toBeUndefined();
    } finally {
      kms.restore();
    }
  });
}
