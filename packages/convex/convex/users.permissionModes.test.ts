import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api } from "./_generated/api";

test("choosing one agent's mode leaves every other agent as it was", async () => {
  const t = convexTest(schema, allModules);
  const ada = await t.run((ctx) => ctx.db.insert("users", { name: "Ada", email: "ada@acme.test", agent_permission_modes: { codex: "full_auto" } } as any));
  const as = t.withIdentity({ subject: `${ada}|session` } as any);
  await as.mutation(api.users.updateAgentPermissionModes, { claude: "bypass" });
  expect(await as.query(api.users.getAgentPermissionModes, {})).toEqual({ codex: "full_auto", claude: "bypass" });
  // An agent nobody chose for still has no choice on record.
  await as.mutation(api.users.updateAgentPermissionModes, { codex: "default" });
  expect(await as.query(api.users.getAgentPermissionModes, {})).toEqual({ codex: "default", claude: "bypass" });
});
