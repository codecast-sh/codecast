import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { provisionalTitle } from "./lib/provisionalTitle";
import { spawnSessionCore } from "./spawn";

setDefaultTimeout(60_000);

// ct-110197: a session is named from the moment its row exists, by what is
// already known (its brief, a bound task), queued or not, so `cast sessions`,
// the inbox and a short-id pill never read "New Session" for work with a
// brief. The name is provisional: the title pass replaces it, and a name a
// person or `--title` gave wins over both.

const TOKEN = "provisional-title-token";
const BRIEF = "Fix codecast's red CI on main. The web shard fails on a stale snapshot.\n\nDetails follow.";

async function world() {
  const t = convexTest(schema, allModules);
  const user = await t.run(async (ctx) => {
    const now = Date.now();
    const u = await ctx.db.insert("users", { emailVerificationTime: 1, name: "Riley" } as any);
    await ctx.db.insert("api_tokens", { user_id: u, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now } as any);
    return u;
  });
  const as = t.withIdentity({ subject: `${user}|test` });
  const row = (id: any) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const spawn = (args: Record<string, unknown>) =>
    t.mutation(api.spawn.createSessionFromCli, { api_token: TOKEN, project_path: "/Users/riley/src/app", git_root: "/Users/riley/src/app", ...args } as any) as Promise<any>;
  const compose = async (opts: Record<string, unknown>) => {
    const out: any = await as.mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", project_path: "/Users/riley/src/app", session_id: `pt-${Math.random()}`, ...opts }], patches: {} });
    return out?.result ?? out;
  };
  return { t, user, as, row, spawn, compose };
}

describe("a spawned session", () => {
  test("is named by its brief from its first frame, and the title pass still replaces it", async () => {
    const { t, row, spawn } = await world();
    const { conversation_id } = await spawn({ prompt: BRIEF });
    const born = await row(conversation_id);
    expect(born.title).toBe("Fix codecast's red CI on main");
    expect(born.title_is_custom).toBeUndefined();
    expect(born.skip_title_generation).toBeUndefined();
    expect(born.subtitle).toBeUndefined();

    await t.mutation(internal.titleGeneration.setTitleAndSubtitle, { conversation_id, title: "Red CI on main fixed", subtitle: "Snapshot refreshed" });
    expect((await row(conversation_id)).title).toBe("Red CI on main fixed");
  });

  test("a --title keeps its name over the brief", async () => {
    const { row, spawn } = await world();
    const { conversation_id } = await spawn({ prompt: BRIEF, title: "Prove · ct-42" });
    const born = await row(conversation_id);
    expect(born.title).toBe("Prove · ct-42");
    expect(born.title_is_custom).toBe(true);
  });

  test("a flow station's brief is named by its task, not the harness header", async () => {
    const { row, spawn } = await world();
    const { conversation_id } = await spawn({ prompt: "[Workflow harness — user request] step 2 of 4\n  Review the store change for leaks" });
    expect((await row(conversation_id)).title).toBe("Review the store change for leaks");
  });

  test("a handoff is named by the session it continues, not its document's id heading", async () => {
    const { t, user, row } = await world();
    const id = await t.run(async (ctx: any) => {
      const from = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "src", short_id: "jx7srcx", title: "Photo library organization", status: "active", started_at: 1, updated_at: 1, message_count: 4 } as any);
      return (await spawnSessionCore(ctx, user, { handoffFrom: await ctx.db.get(from), projectPath: "/tmp/x", prompt: "# Handed off from jx7srcx: Photo library organization\n\nRan on Claude." })).conversationId;
    });
    expect((await row(id)).title).toBe("Photo library organization");
  });

  test("a fire-and-forget start is named by the request, not the guidance appended to it", async () => {
    const { row, spawn } = await world();
    const { conversation_id } = await spawn({ prompt: "Make the inbox badge count stashed sessions", fire_and_forget: true });
    expect((await row(conversation_id)).title).toBe("Make the inbox badge count stashed sessions");
  });
});

describe("a composer session", () => {
  test("started for a task is named by the task", async () => {
    const { t, user, row, compose } = await world();
    const task = await t.run(async (ctx) => ctx.db.insert("tasks", { user_id: user, title: "Rename the billing tables", status: "open", short_id: "ct-7", created_at: Date.now(), updated_at: Date.now(), workspace: `user:${user}` } as any));
    const id = await compose({ linked_object: { type: "task", id: task } });
    expect((await row(id)).title).toBe("Rename the billing tables");
  });

  test("made before anything is typed is named by its first send, and only its first", async () => {
    const { as, row, compose } = await world();
    const id = await compose({});
    expect((await row(id)).title).toBeUndefined();
    const send = (text: string, clientId: string) =>
      as.mutation(api.dispatch.dispatch, { action: "sendMessage", args: [String(id), text, null, clientId] } as any);
    await send("Why does the deploy script skip the lockfile check? It used to run.", "cid-1");
    expect((await row(id)).title).toBe("Why does the deploy script skip the lockfile check?");
    await send("Also look at the lint step", "cid-2");
    expect((await row(id)).title).toBe("Why does the deploy script skip the lockfile check?");
  });

  test("fire and forget from the composer is named by the request", async () => {
    const { row, compose } = await world();
    const id = await compose({ fire_and_forget: true, first_message: "Add a retry budget to the webhook sender" });
    expect((await row(id)).title).toBe("Add a retry budget to the webhook sender");
  });
});

describe("provisionalTitle", () => {
  test("takes the first text with words, cut by the shared rule", () => {
    expect(provisionalTitle(undefined, "  ", "Ship the fix. Then tell Sam.")).toEqual({ title: "Ship the fix" });
    expect(provisionalTitle("<session-message from=\"jx7abcd\">\nCheck the deploy\n</session-message>")).toEqual({ title: "Check the deploy" });
    expect(provisionalTitle("<pasted_content>\nPort the v1 routes\n</pasted_content>")).toEqual({ title: "Port the v1 routes" });
    expect(provisionalTitle(null, "")).toEqual({});
  });

  test("a brief that opens with a heading or list item is named by its words", () => {
    expect(provisionalTitle("# Fix the inbox\n\nThe badge is wrong.")).toEqual({ title: "Fix the inbox" });
    expect(provisionalTitle("## Goal\nShip it")).toEqual({ title: "Goal" });
    expect(provisionalTitle("- Port the v1 routes\n- Then v2")).toEqual({ title: "Port the v1 routes" });
    expect(provisionalTitle("> Quoted ask")).toEqual({ title: "Quoted ask" });
    expect(provisionalTitle("1. Rename the tables")).toEqual({ title: "Rename the tables" });
    expect(provisionalTitle("#123 is flaky")).toEqual({ title: "#123 is flaky" });
  });
});
