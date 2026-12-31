// A trigger's `--profile` is the profile of the client it runs: a Claude provider profile or an OpenCode profile, never
// a Codex one (a trigger's run is a pane and a Codex profile lives in its app-server). The pin is a choice about who
// pays, so it is refused where it cannot hold, kept out of a teammate's reads, and not handed to a daemon that would
// start the run on the machine's own login.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { OLD_DAEMON_PIN_ERROR } from "@codecast/shared/contracts/triggerAgent";
import { stampInboxViewerFields } from "./conversations";
import { parkedRunDroppedBy, runPinsOf } from "./lib/agentTaskRows";
import { collectLiveActivitySessions } from "./lib/liveActivitySessions";
import { ACCOUNT_ERROR_TEXT } from "./lib/poolLogins";
import { projectAction } from "./syncLog";
import { T0, TOKEN, pinWorld, taskOf } from "./pinWorld.testkit";

setDefaultTimeout(60_000);

const MATE_TOKEN = "n".repeat(64);
const base = { api_token: TOKEN, title: "Nightly", prompt: "review", schedule_type: "once" as const, run_at: T0 + 60_000 };
const create = (w: any, fields: Record<string, unknown>) => w.t.mutation(api.agentTasks.createTask, { ...base, ...fields });
const edit = (w: any, id: any, fields: Record<string, unknown>) => w.t.mutation(api.agentTasks.updateTask, { api_token: TOKEN, task_id: id, ...fields });
const taskIn = (w: any, id: any) => w.t.run((ctx: any) => ctx.db.get(id));
const pinsOf = (row: any) => [row.cc_account, row.claude_profile, row.codex_profile, row.opencode_profile];
const stored = (w: any) => w.t.run((ctx: any) => ctx.db.query("agent_tasks").collect());
const idOf = (made: any) => made?.id ?? made;

describe("--profile on a new trigger is the profile of the client it runs", () => {
  test("an opencode trigger stores an OpenCode profile, a claude one a Claude provider profile, and a definition's client decides when none is named", async () => {
    const w = await pinWorld([]);
    await w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: "ad-scout", name: "scout", description: "d", created_at: 1, agent: "opencode" }));
    const rows = [];
    for (const fields of [{ agent_type: "opencode", profile: "go" }, { agent_type: "claude", profile: "claude-go" }, { profile: "go", agent_definition: "scout" }, { profile: "claude-go" }]) {
      rows.push(await taskIn(w, idOf(await create(w, fields))));
    }
    expect(rows.map(pinsOf)).toEqual([
      [undefined, undefined, undefined, "go"],
      [undefined, "claude-go", undefined, undefined],
      [undefined, undefined, undefined, "go"],
      [undefined, "claude-go", undefined, undefined],
    ]);
  });

  test("a codex trigger stores a Codex profile, a client with no profiles is told what a profile is for, and a name no profile has is refused", async () => {
    const w = await pinWorld([]);
    const byFlag = idOf(await create(w, { agent_type: "codex", profile: "work" }));
    const byField = idOf(await create(w, { agent_type: "codex", codex_profile: "work-2" }));
    expect(pinsOf(await taskIn(w, byFlag))).toEqual([undefined, undefined, "work", undefined]);
    expect(pinsOf(await taskIn(w, byField))).toEqual([undefined, undefined, "work-2", undefined]);
    await expect(create(w, { agent_type: "cursor", profile: "go" })).rejects.toThrow(/cursor runs take no Claude provider profile/);
    await expect(create(w, { agent_type: "codex", profile: "Not A Profile" })).rejects.toThrow(/not a profile id/);
    expect(await stored(w)).toHaveLength(2);
  });

  test("a profile of the other client, a name no profile has and a profile beside an account are refused", async () => {
    const w = await pinWorld([]);
    await expect(create(w, { agent_type: "opencode", claude_profile: "claude-go" })).rejects.toThrow(/opencode runs take no Claude provider profile/);
    await expect(create(w, { agent_type: "claude", opencode_profile: "go" })).rejects.toThrow(/claude runs take no OpenCode profile/);
    await expect(create(w, { agent_type: "opencode", profile: "Go" })).rejects.toThrow(/not a profile id/);
    await expect(create(w, { agent_type: "claude", profile: "claude-go", cc_account: "work" })).rejects.toThrow(/one of --account and --profile/);
    await expect(create(w, { agent_type: "opencode", opencode_profile: "go", claude_profile: "claude-go" })).rejects.toThrow(/runs under one profile/);
    expect(await stored(w)).toHaveLength(0);
  });

  test("spaces around a profile are dropped, on a create as on an edit", async () => {
    const w = await pinWorld([]);
    const id = idOf(await create(w, { agent_type: "opencode", profile: " go " }));
    expect((await taskIn(w, id)).opencode_profile).toBe("go");
    await edit(w, id, { profile: " two " });
    expect((await taskIn(w, id)).opencode_profile).toBe("two");
  });

  test("profile beside a client's own profile field is refused, on a create and on an edit, and nothing changes", async () => {
    const w = await pinWorld([]);
    await expect(create(w, { agent_type: "opencode", profile: "go", opencode_profile: "two" })).rejects.toThrow(/Pass profile or opencode_profile, not both/);
    expect(await stored(w)).toHaveLength(0);
    const id = idOf(await create(w, { agent_type: "opencode", profile: "go" }));
    await expect(edit(w, id, { profile: "two", claude_profile: "claude-go" })).rejects.toThrow(/Pass profile or claude_profile, not both/);
    expect(pinsOf(await taskIn(w, id))).toEqual([undefined, undefined, undefined, "go"]);
  });

  test("a trigger that runs inside a session takes no profile, because it runs on the account that session runs on", async () => {
    const w = await pinWorld([{ session_id: "home" }]);
    await expect(create(w, { agent_type: "opencode", profile: "go", originating_conversation_id: String(w.ids.convs[0]) })).rejects.toThrow(/keeps the account that session runs on/);
    expect(await stored(w)).toHaveLength(0);
  });

  test("the web's create says it in plain words, with no flag in them", async () => {
    const w = await pinWorld([]);
    const refusal = await w.as.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", run_at: T0 + 60_000, agent_type: "opencode", claude_profile: "claude-go" }).catch((e: Error) => e.message);
    expect(refusal).toMatch(/take no Claude provider profile/);
    expect(refusal).not.toMatch(/--/);
    const made = await w.as.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", run_at: T0 + 60_000, agent_type: "opencode", opencode_profile: "go" });
    expect((await taskIn(w, idOf(made))).opencode_profile).toBe("go");
  });

  test("a copy keeps the pin its owner reviewed while the original still has it, and is refused once the original moved", async () => {
    const w = await pinWorld([]);
    const original = idOf(await create(w, { agent_type: "opencode", profile: "go" }));
    const copy = (reviewed: Record<string, unknown>) => w.as.mutation(api.agentTasks.webCreate, { prompt: "p", schedule_type: "once", run_at: T0 + 60_000, agent_type: "opencode", copy_of: { task_id: original, ...reviewed } });
    expect((await taskIn(w, idOf(await copy({ opencode_profile: "go" })))).opencode_profile).toBe("go");
    await edit(w, original, { profile: "other" });
    await expect(copy({ opencode_profile: "go" })).rejects.toThrow(/changed after you reviewed this copy/);
  });
});

describe("an edit of the agent or the profile", () => {
  const opencodeTrigger = async () => {
    const w = await pinWorld([]);
    return { w, id: idOf(await create(w, { agent_type: "opencode", profile: "go" })) };
  };

  test("a change of agent alone leaves the old client's profile behind, which is refused and says what to do, and the row is unchanged", async () => {
    const { w, id } = await opencodeTrigger();
    await expect(edit(w, id, { agent_type: "claude" })).rejects.toThrow(/claude runs take no OpenCode profile.*--profile ""/);
    await expect(w.as.mutation(api.agentTasks.webUpdate, { task_id: id, agent_type: "claude" })).rejects.toThrow(/claude runs take no OpenCode profile\. Remove the profile, or run it as opencode$/);
    expect(pinsOf(await taskIn(w, id))).toEqual([undefined, undefined, undefined, "go"]);
    expect((await taskIn(w, id)).agent_type).toBe("opencode");
  });

  test("a change of agent with --profile moves the profile to the new client's and takes the old one off, and an empty one takes it off", async () => {
    const { w, id } = await opencodeTrigger();
    await edit(w, id, { agent_type: "claude", profile: "claude-go" });
    expect(pinsOf(await taskIn(w, id))).toEqual([undefined, "claude-go", undefined, undefined]);
    await edit(w, id, { profile: "" });
    expect(pinsOf(await taskIn(w, id))).toEqual([undefined, undefined, undefined, undefined]);
    await edit(w, id, { agent_type: "opencode", profile: "go" });
    expect(pinsOf(await taskIn(w, id))).toEqual([undefined, undefined, undefined, "go"]);
  });

  test("--profile alone follows the agent the trigger already runs, or the one its definition names", async () => {
    const w = await pinWorld([]);
    await w.t.run((ctx: any) => ctx.db.insert("agent_definitions", { user_id: w.ids.user, workspace: `user:${w.ids.user}`, short_id: "ad-scout", name: "scout", description: "d", created_at: 1, agent: "opencode" }));
    const byDefinition = idOf(await create(w, { agent_definition: "scout" }));
    await edit(w, byDefinition, { profile: "go" });
    expect(pinsOf(await taskIn(w, byDefinition))).toEqual([undefined, undefined, undefined, "go"]);
    const codex = idOf(await create(w, { agent_type: "codex" }));
    await edit(w, codex, { profile: "work" });
    expect(pinsOf(await taskIn(w, codex))).toEqual([undefined, undefined, "work", undefined]);
  });

  test("the web's edit of anything else keeps a profile it has no way to set, and the history names the field and keeps the old value for the owner", async () => {
    const { w, id } = await opencodeTrigger();
    await w.as.mutation(api.agentTasks.webUpdate, { task_id: id, prompt: "a better prompt" });
    expect(pinsOf(await taskIn(w, id))).toEqual([undefined, undefined, undefined, "go"]);
    await edit(w, id, { profile: "" });
    const history: any = await w.t.query(api.agentTasks.listRevisions, { api_token: TOKEN, task_id: id });
    const last = history.revisions[history.revisions.length - 1];
    expect(last.changed_fields).toContain("opencode_profile");
    expect(last.before.opencode_profile).toBe("go");
  });

  test("a parked run is dropped by an edit of a Codex or OpenCode profile, as it is by an edit of the account", () => {
    const task = { parked_run_session_uuid: "u", agent_type: "claude" } as any;
    // toEqual reads an undefined key as an absent one, so the key itself is what is asked.
    expect("parked_run_session_uuid" in parkedRunDroppedBy(task, { opencode_profile: "go" }, ["opencode_profile"])).toBe(true);
    expect("parked_run_session_uuid" in parkedRunDroppedBy(task, { codex_profile: "go" }, ["codex_profile"])).toBe(true);
    expect("parked_run_session_uuid" in parkedRunDroppedBy(task, { title: "x" }, ["title"])).toBe(false);
  });
});

/** An OpenCode trigger of the owner's, in a team the teammate belongs to, with a run that failed on its pin. */
async function sharedWorld() {
  const w = await pinWorld([{ session_id: "home" }]);
  const id = await w.t.run(async (ctx: any) => {
    const team = await ctx.db.insert("teams", { name: "T", created_at: 1, invite_code: "x" } as any);
    for (const u of [w.ids.user, w.ids.mate]) await ctx.db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: 1, visibility: "full" } as any);
    await ctx.db.insert("api_tokens", { user_id: w.ids.mate, token_hash: await hashToken(MATE_TOKEN), name: "cli", created_at: T0, last_used_at: T0 });
    await ctx.db.patch(w.ids.convs[0], { team_id: team, is_private: false, team_visibility: "full" });
    const project = await ctx.db.insert("projects", { user_id: w.ids.user, team_id: team, workspace: `team:${team}`, title: "P", status: "active", created_at: 1, updated_at: 1 } as any);
    return ctx.db.insert("agent_tasks", taskOf(w.ids.user, {
      agent_type: "opencode", opencode_profile: "go-zen", short_id: "tr-9", project_id: project, project_spawn: true, created_by_conversation_id: w.ids.convs[0],
      last_run_failed: true, last_run_summary: "Failed: OpenCode profile \"go-zen\" is not on this machine. The run was not started on another account: a pin is a choice about who pays",
    }));
  });
  return { w, id };
}

describe("a teammate who may see an OpenCode trigger", () => {
  test("reads that it is pinned and never the profile's name, in the list, the history, the page and the failure of its run", async () => {
    const { w, id } = await sharedWorld();
    await edit(w, id, { profile: "go-two" });
    const leaks = (v: unknown) => JSON.stringify(v ?? null).includes("go-zen") || JSON.stringify(v ?? null).includes("go-two");
    const list: any[] = await w.t.query(api.agentTasks.listTasks, { api_token: MATE_TOKEN, refs: [String(id)] });
    expect(list).toHaveLength(1);
    expect(list[0].pinned).toBe(true);
    expect(leaks(list)).toBe(false);
    expect(leaks(await w.t.query(api.agentTasks.listRevisions, { api_token: MATE_TOKEN, task_id: id }))).toBe(false);
    const page: any = await w.asMate.query(api.agentTasks.webGet, { id });
    expect(page.pinned).toBe(true);
    expect(leaks(page)).toBe(false);
    expect(page.last_run_summary).toContain("pinned to was not available");
    // The owner reads the name, as before.
    expect(((await w.t.query(api.agentTasks.listTasks, { api_token: TOKEN, refs: [String(id)] })) as any[])[0].opencode_profile).toBe("go-two");
    expect(JSON.stringify(await w.t.query(api.agentTasks.listRevisions, { api_token: TOKEN, task_id: id }))).toContain("go-zen");
  });
});

describe("the run of a trigger pinned to an OpenCode profile, read by a teammate who may read the owner's accounts", () => {
  const task = { opencode_profile: "go-zen" } as any;
  const failed = 'OpenCode could not start "go-zen": no such login';

  test("carries the marker that keeps the profile's name with its owner, whether or not the machine had already put the profile on it", () => {
    expect(runPinsOf(task, {})).toEqual({ opencode_profile: "go-zen", cc_pin_fixed: false });
    expect(runPinsOf(task, { opencode_profile: "go-zen" })).toEqual({ cc_pin_fixed: false });
    expect(runPinsOf(task, { opencode_profile: "go-zen", cc_pin_fixed: false })).toEqual({});
    expect(runPinsOf({} as any, {})).toEqual({}); // a run nobody pinned is not marked
  });

  test("its start error names no profile in the inbox row, the sync log and the phone's live activity, and the owner reads it as written", async () => {
    const now = Date.now();
    const w = await pinWorld([{ session_id: "run", agent_type: "opencode", status: "active", session_error: failed }]);
    const id = w.ids.convs[0];
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(id, runPinsOf(task, await ctx.db.get(id)));
      for (const user_id of [w.ids.user, w.ids.mate]) await ctx.db.insert("managed_sessions", { session_id: `ms-${user_id}`, conversation_id: id, user_id, pid: 1, started_at: now, last_heartbeat: now, agent_status: "working", agent_status_updated_at: now });
    });
    const strip = async (viewer: any) => (await w.t.run((ctx: any) => collectLiveActivitySessions(ctx, viewer, now))).map((r: any) => r.detail);
    expect([await strip(w.ids.mate), await strip(w.ids.user)]).toEqual([[ACCOUNT_ERROR_TEXT], [failed]]);
    const conv = await w.row(id);
    const inbox = async (viewer: any) => {
      const row: any = { session_error: conv.session_error };
      await stampInboxViewerFields(row, conv, viewer, null, async () => ({ name: "A", email: "a@x.com" }) as any);
      return row.session_error;
    };
    expect([await inbox(w.ids.mate), await inbox(w.ids.user)]).toEqual([ACCOUNT_ERROR_TEXT, failed]);
    const logged = { position: 1, entity_type: "conversations", entity_id: "c1", op: "upsert", access_owner: String(w.ids.user), access_grants: ["team:t1"], patch: { session_error: failed, opencode_profile: "go-zen", cc_pin_fixed: conv.cc_pin_fixed } } as any;
    const cargo = (viewer: any) => projectAction(logged, { userId: String(viewer), heldKeys: new Set([`user:${viewer}`, "team:t1"]) }, true, {}).patch;
    expect(cargo(w.ids.mate)).toEqual({ session_error: ACCOUNT_ERROR_TEXT, cc_pin_fixed: false });
    expect(cargo(w.ids.user)).toMatchObject({ session_error: failed });
  });
});

describe("a daemon older than the Codex and OpenCode profiles", () => {
  const claim = (w: any, id: any, extra: Record<string, unknown> = {}) => w.t.mutation(api.agentTasks.claimTask, { api_token: TOKEN, task_id: id, daemon_id: "d1", ...extra });
  const poll = async (w: any, extra: Record<string, unknown> = {}) => ((await w.t.query(api.agentTasks.getDueTasks, { api_token: TOKEN, limit: 10, ...extra })) as any[]).map((t) => t.title);
  const add = (w: any, fields: Record<string, unknown>) => w.t.run((ctx: any) => ctx.db.insert("agent_tasks", taskOf(w.ids.user, { agent_type: "opencode", ...fields })));

  test("that knows the account pins is refused a pinned opencode run, and the failure is on the trigger's log, never a run on the machine's login", async () => {
    const w = await pinWorld([]);
    const id = await add(w, { opencode_profile: "go" });
    expect(await claim(w, id, { run_pins: true })).toBeNull();
    const row = await taskIn(w, id);
    expect(row.last_run_summary).toBe(`Failed: ${OLD_DAEMON_PIN_ERROR}`);
    expect(row.last_run_failed).toBe(true);
    expect(row.status).toBe("scheduled"); // another machine on a newer codecast still finds it due
    expect(await claim(w, id)).toBeNull();
    expect(await claim(w, id, { run_pins: true, profile_pins: true })).toMatchObject({ opencode_profile: "go" });
  });

  test("is handed the runs it can start first, and a pinned one only behind them, once", async () => {
    const w = await pinWorld([]);
    await add(w, { title: "pinned", short_id: "tr-p", opencode_profile: "go", run_at: T0 - 5000 });
    await add(w, { title: "plain", short_id: "tr-q", agent_type: "claude", run_at: T0 - 4000 });
    expect(await poll(w, { run_pins: true })).toEqual(["plain", "pinned"]);
    expect(await claim(w, await add(w, { short_id: "tr-r", opencode_profile: "go" }), { run_pins: true })).toBeNull();
    expect(await poll(w, { run_pins: true, profile_pins: true })).toContain("pinned");
  });

  test("a claim of a pinned opencode trigger carries the profile on every claim, a retry included, and never resumes a parked run", async () => {
    const w = await pinWorld([]);
    const id = await add(w, { opencode_profile: "go", parked_run_session_uuid: "11111111-2222-3333-4444-555555555555" });
    const says = { run_pins: true, profile_pins: true };
    const first = await claim(w, id, says);
    expect(first.opencode_profile).toBe("go");
    expect(first.parked_run_session_uuid).toBeUndefined();
    // The answer was lost: the same daemon claims again and gets the firing it holds, with the pin.
    expect(await claim(w, id, says)).toMatchObject({ opencode_profile: "go" });
  });

  test("a trigger without a new profile is claimed by a daemon that knows only the account pins, as before", async () => {
    const w = await pinWorld([]);
    const id = await add(w, { agent_type: "claude", cc_account: "work" });
    expect(await claim(w, id, { run_pins: true })).toMatchObject({ cc_account: "work" });
  });
});
