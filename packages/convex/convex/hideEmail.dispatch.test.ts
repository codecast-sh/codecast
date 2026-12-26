// The switch's write rides the store's dispatch (setHideEmail) to users.updatePrivacySettings, and its answer is what the settings
// screens tell the person: the name now stored and whether the switch changed it.
import { expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);

const press = (w: any, who: any, on: boolean) => w.as(who).mutation(api.dispatch.dispatch, { action: "setHideEmail", args: [on] });

test("turning it on tells a person whose name was her address the new one, and off puts the old one back", async () => {
  const w = await hideWorld(false);
  await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name: MIA }));
  expect(await press(w, w.mia, true)).toEqual({ name: "Teammate", name_changed: true });
  expect((await w.t.run((ctx: any) => ctx.db.get(w.mia))).hide_email).toBe(true);
  expect(await press(w, w.mia, false)).toEqual({ name: MIA, name_changed: true });
  expect((await w.t.run((ctx: any) => ctx.db.get(w.mia))).hide_email).toBeUndefined();
});

test("a person whose name was already a name is told it did not change", async () => {
  const w = await hideWorld(false);
  await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name: "Mia" }));
  expect(await press(w, w.mia, true)).toEqual({ name: "Mia", name_changed: false });
  expect(await press(w, w.mia, false)).toEqual({ name: "Mia", name_changed: false });
});
