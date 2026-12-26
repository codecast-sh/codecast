// What somebody holding a public link, or nobody signed in, reads about a person who hides their address, whose display
// name (sign-in fills it for some accounts) held it when she turned the setting on: it was replaced then, so a public
// page reads the name now stored.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { publicPersonLabel, publicPersonName } from "./lib/personLabel";
import { publicPersonName as sharedByAttribution } from "./sendAttribution";

setDefaultTimeout(60_000);
const LEAK = /mia\.cole/i;

async function world(name: string, extra: Record<string, unknown> = {}) {
  const w = await hideWorld(false);
  await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name, username: "mia-c", public_profile_enabled: true, ...extra }));
  await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  return w;
}

describe("a stranger reads a name, never the address or the part before the @", () => {
  for (const name of [MIA, "mia.cole", "Mia.Cole"]) {
    test(`shared task, with the name ${name}`, async () => {
      const w = await world(name);
      await w.t.run((ctx: any) => ctx.db.insert("tasks", { team_id: w.team, workspace: `team:${w.team}`, user_id: w.mia, creator_user_id: w.mia, title: "T", short_id: "sh-1", task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1, share_token: "sharedtok-1" }));
      const read: any = await w.t.query(api.publicShare.getSharedTask, { share_token: "sharedtok-1" });
      expect(read.user.name).toBe("mia-c"); // the handle: turning the setting on replaced the name
      expect(JSON.stringify(read)).not.toMatch(LEAK);
    });
    test(`public profile, with the name ${name}`, async () => {
      const w = await world(name);
      const read: any = await w.t.query(api.users.getPublicProfile, { username: "mia-c" });
      expect(read).not.toBeNull();
      expect(JSON.stringify(read)).not.toMatch(LEAK);
    });
    test(`a shared board, with the name ${name}`, async () => {
      const w = await world(name);
      await w.t.run((ctx: any) => ctx.db.insert("docs", { user_id: w.mia, team_id: w.team, title: "B", content: "", doc_type: "board", source: "human", created_at: 1, updated_at: 1, share_token: "boardtok-1", workspace: `team:${w.team}` }));
      const read: any = await w.t.query(api.liveArtifacts.sharedElements, { share_token: "boardtok-1" });
      expect(read.doc.user.name).toBe("mia-c");
      expect(JSON.stringify(read)).not.toMatch(LEAK);
    });
  }
  test("a chosen name is kept, and a person who shows their address is named as before", async () => {
    const hider = await world("Mia Cole");
    const read: any = await hider.t.query(api.users.getPublicProfile, { username: "mia-c" });
    expect(read.name).toBe("Mia Cole");
    expect(publicPersonName({ name: "Mia.Cole", email: MIA })).toBe("Mia.Cole");
  });
  test("the one function is the same in both modules", () => {
    expect(sharedByAttribution).toBe(publicPersonName);
    expect(publicPersonLabel({ name: "Mia Cole", hide_email: true, email: MIA })).toBe("Mia Cole");
    expect(publicPersonLabel({ github_username: "miac", hide_email: true, email: MIA })).toBe("miac");
    expect(publicPersonLabel({ hide_email: true, email: MIA })).toBe("A teammate");
  });
});
