// A session waiting to start (in the work queue, or for a subagent slot) has
// no transcript, so the title pass that names a running session at its second
// message never ran for it: it sat under the first words of its prompt, and a
// priority's New session read "This is new work under pri-270". It is named
// now from the words it will start with, the preamble read past.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { newSessionPrompt } from "@codecast/shared/contracts/priorityNewSession";
import { captureFetch } from "./__golden__/golden.testkit";
import { GB, TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);

const ASK = "Make the inbox badge count stashed sessions, and keep the phone in step.";
const REPLY = JSON.stringify({ title: "Stashed sessions badge", short_title: "Badge", subtitle: "- Asked to count stashed sessions on the inbox badge" });

const fetchStub = captureFetch(REPLY);
beforeEach(() => fetchStub.install());
afterEach(() => fetchStub.restore());

async function scheduledTitlePasses(w: Awaited<ReturnType<typeof world>>, id: Id<"conversations">) {
  return w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((f: any) => f.name.includes("generateTitle") && String(f.args[0]?.conversation_id) === String(id)).length);
}

describe("a session waiting in the work queue", () => {
  test("from a priority's New session is named by the person's words, then by a generated title, before it starts", async () => {
    // No room on the only machine: the composer's create waits in the queue.
    const w = await world({ machines: [{ id: "mac", free: 1 * GB }] });
    const first = `${newSessionPrompt({ short_id: "pri-270" })}${ASK}`;
    const out: any = await w.asUser.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/repo", git_root: "/repo", session_id: "s-queued", first_message: first }], patches: {} });
    const id = (out?.result ?? out) as Id<"conversations">;
    expect((await w.row(id)).start_queue_key).toBeDefined();
    expect((await w.row(id)).title).toBe("Make the inbox badge count stashed sessions, and keep the phone in step");
    expect(await scheduledTitlePasses(w, id)).toBe(0);

    // The composer's first send is held while the row waits; it schedules one pass.
    await w.asUser.mutation(api.dispatch.dispatch, { action: "sendMessage", args: [String(id), first, null, "cid-1"] } as any);
    expect((await w.row(id)).title_gen_scheduled_at).toBeDefined();
    expect(await scheduledTitlePasses(w, id)).toBe(1);
    await w.asUser.mutation(api.dispatch.dispatch, { action: "sendMessage", args: [String(id), "Also the sidebar count", null, "cid-2"] } as any);
    expect(await scheduledTitlePasses(w, id)).toBe(1);

    const input = await w.t.query(internal.titleGeneration.getConversationForTitle, { conversation_id: id });
    expect(input!.spine.map((m) => m.content)).toEqual([ASK, "Also the sidebar count"]);

    fetchStub.bodies.length = 0;
    await w.t.action(internal.titleGeneration.generateTitle, { conversation_id: id });
    expect(fetchStub.bodies.length).toBe(1);
    expect(fetchStub.bodies[0]).toContain("Make the inbox badge count stashed sessions");
    expect(fetchStub.bodies[0]).not.toContain("This is new work under");
    expect(await w.row(id)).toMatchObject({ title: "Stashed sessions badge", short_title: "Badge" });
    expect((await w.row(id)).start_queue_key).toBeDefined();
  });

  test("a `cast spawn` brief schedules a pass; a --title keeps its name and schedules none", async () => {
    const w = await world({ machines: [{ id: "mac", free: 1 * GB }] });
    const spawn = (extra: Record<string, unknown>) => w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", ...extra } as any) as Promise<any>;
    const briefed = (await spawn({ prompt: ASK })).conversation_id as Id<"conversations">;
    expect((await w.row(briefed)).start_queue_key).toBeDefined();
    expect(await scheduledTitlePasses(w, briefed)).toBe(1);
    const named = (await spawn({ prompt: ASK, title: "Badge · ct-9" })).conversation_id as Id<"conversations">;
    expect((await w.row(named)).start_queue_key).toBeDefined();
    expect(await scheduledTitlePasses(w, named)).toBe(0);
  });

  test("a session that starts at once is left to the usual pass at its second message", async () => {
    const w = await world({ machines: [{ id: "mac", free: 40 * GB }] });
    const res: any = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", prompt: ASK } as any);
    const id = res.conversation_id as Id<"conversations">;
    expect((await w.row(id)).start_queue_key).toBeUndefined();
    expect(await scheduledTitlePasses(w, id)).toBe(0);
  });
});

describe("a worker waiting for a subagent slot", () => {
  test("is named from its held brief", async () => {
    const w = await world({ flag: false });
    const lead = await w.conv("lead", { message_count: 3 });
    const spawn = (prompt: string) => w.t.mutation(api.spawn.createSessionFromCli, {
      api_token: TOKEN, prompt, agent_type: "claude_code", project_path: "/repo", git_root: "/repo", parent_session: String(lead), subagent_caps: { per_session: 1 },
    } as any) as Promise<any>;
    await spawn("Run the first check");
    const waiting = (await spawn(ASK)).conversation_id as Id<"conversations">;
    expect((await w.row(waiting)).subagent_slot).toBe("queued");
    expect(await scheduledTitlePasses(w, waiting)).toBe(1);
    const input = await w.t.query(internal.titleGeneration.getConversationForTitle, { conversation_id: waiting });
    expect(input!.spine.map((m) => m.content)).toEqual([ASK]);
  });
});
