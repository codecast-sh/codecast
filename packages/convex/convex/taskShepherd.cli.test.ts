// What `cast task shepherd` answers an agent: the shepherding session is named by its title only where that agent may be
// told of the session (the route is `hides` in lib/noMemory.ts, so the gate sets `agent_read`, and `no_memory` for a
// caller that runs without memory itself).
import { describe, expect, test } from "bun:test";
import { shepherdWorld, taskShepherdApi, tokenFor } from "./taskShepherd.testkit";

async function shepherded(session: { no_memory?: boolean } = {}) {
  const w = await shepherdWorld();
  await tokenFor(w, w.ids.owner, "tok-owner");
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  if (session.no_memory) await w.t.run((ctx: any) => ctx.db.patch(w.ids.session, { no_memory: true }));
  return w;
}
const status = (w: Awaited<ReturnType<typeof shepherded>>, flags: Record<string, unknown> = {}) =>
  w.t.mutation(taskShepherdApi.cli, { api_token: "tok-owner", short_id: "ct-1", action: "status", ...flags }) as Promise<any>;

describe("the session a shepherd names", () => {
  test("a person's own shell, and an agent for a session that keeps memory, read its title", async () => {
    const w = await shepherded();
    const title = ((await status(w)).shepherd.session ?? {}).title;
    expect(typeof title).toBe("string");
    expect((await status(w, { agent_read: true })).shepherd.session.title).toBe(title);
  });

  test("an agent is not told the title of a session that ran without memory, and the session is still named", async () => {
    const w = await shepherded({ no_memory: true });
    expect((await status(w)).shepherd.session.title).toBeDefined();
    const answer = await status(w, { agent_read: true });
    expect(answer.shepherd.session.title).toBeUndefined();
    expect(answer.shepherd.session.id).toBeDefined();
  });

  test("a caller that runs without memory itself is told no title at all", async () => {
    const w = await shepherded();
    expect((await status(w, { agent_read: true, no_memory: true })).shepherd.session.title).toBeUndefined();
  });
});
