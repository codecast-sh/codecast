// Moving a session to the folder, and workspace, its work belongs in
// (folderMove.ts, lib/folderMove.ts): the drift notice, the direction of a
// move, its refusals, and the cards whose owner's answer acts server-side.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { moveDirection } from "./lib/folderMove";

setDefaultTimeout(30_000);

const api = anyApi as any;
const internal = anyApi as any;
const JASON = "j".repeat(64);
const ANA = "a".repeat(64);
const UNION_REPO = "/code/union-mobile";
const LAB_REPO = "/code/lab";
const SIT_REPO = "/code/sit";

async function world() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const jason = await ctx.db.insert("users", { name: "Jason", email: "jason@example.com" } as any);
    const ana = await ctx.db.insert("users", { name: "Ana", email: "ana@example.com" } as any);
    const union = await ctx.db.insert("teams", { name: "Union", created_at: 0, invite_code: "union" } as any);
    const lab = await ctx.db.insert("teams", { name: "Lab", created_at: 0, invite_code: "lab" } as any);
    for (const [user, team] of [[jason, union], [ana, union], [jason, lab]] as const) {
      await ctx.db.insert("team_memberships", { user_id: user, team_id: team, role: "admin", joined_at: 0 } as any);
    }
    await ctx.db.insert("api_tokens", { user_id: jason, token_hash: await hashToken(JASON), name: "cli", created_at: 0, last_used_at: 0 } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(ANA), name: "cli", created_at: 0, last_used_at: 0 } as any);
    await ctx.db.insert("directory_team_mappings", { user_id: jason, path_prefix: UNION_REPO, team_id: union, auto_share: true } as any);
    await ctx.db.insert("directory_team_mappings", { user_id: jason, path_prefix: LAB_REPO, team_id: lab, auto_share: true } as any);
    return { jason, ana, union, lab };
  });
  let n = 0;
  const conv = (extra: Record<string, unknown> = {}) => t.run(async (ctx) => {
    const now = Date.now();
    const short_id = `jx${String(++n).padStart(5, "0")}`;
    return ctx.db.insert("conversations", {
      user_id: ids.jason, agent_type: "claude_code", session_id: `sess-${short_id}`, short_id, title: "Fix the sit timer",
      started_at: now, updated_at: now, message_count: 4, status: "active",
      project_path: UNION_REPO, git_root: UNION_REPO,
      team_id: ids.union, is_private: false, auto_shared: true, ...extra,
    } as any);
  });
  const row = (id: any) => t.run(async (ctx) => (await ctx.db.get(id)) as any);
  const pending = (id: any) => t.run(async (ctx) => (await ctx.db.query("pending_messages").collect()).filter((m: any) => String(m.conversation_id) === String(id)).map((m: any) => m.content as string));
  const commands = (id: any) => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect())
    .filter((c: any) => (c.args ?? "").includes(String(id)))
    .map((c: any) => ({ command: c.command, args: JSON.parse(c.args) })));
  const drift = (sessionId: string, dir: string, token = JASON) =>
    t.mutation(api.folderMove.reportFolderDrift, { api_token: token, session_id: sessionId, dir, git_root: dir });
  const move = (session: string, dir: string, token = JASON) =>
    t.mutation(api.folderMove.moveToFolder, { api_token: token, session, dir, git_root: dir });
  /** A person's click on the web or the phone, signed in (sessionDecisions.resolve). */
  const answer = (decision: any, index: number, user: any = ids.jason) =>
    t.withIdentity({ subject: `${user}|session` }).mutation(api.sessionDecisions.resolve, { decision_id: decision, status: "answered", answer_index: index });
  const dismiss = (decision: any, user: any) =>
    t.withIdentity({ subject: `${user}|session` }).mutation(api.sessionDecisions.resolve, { decision_id: decision, status: "dismissed" });
  /** `cast decide answer` through an API token, with no session id. */
  const cliAnswer = (decision: any, index: number, token = JASON) =>
    t.mutation(api.sessionDecisions.answer, { api_token: token, decision_id: String(decision), answer_index: index });
  /** Run the scheduled functions named `module:fn` not run yet, until none are left. */
  const ran = new Set<string>();
  const runScheduled = async (name: string) => {
    for (;;) {
      const due = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.name === name && !ran.has(String(f._id))));
      if (!due.length) return;
      const [mod, fn] = name.split(":");
      for (const f of due) {
        ran.add(String(f._id));
        await t.mutation(internal[mod][fn], f.args[0]);
      }
    }
  };
  return { t, ids, conv, row, pending, commands, drift, move, answer, dismiss, cliAnswer, runScheduled };
}

const VIS = ["team_id", "is_private", "auto_shared", "team_visibility"] as const;
const visOf = (r: any) => Object.fromEntries(VIS.map((k) => [k, r[k] === undefined ? undefined : String(r[k])]));

describe("direction of a move", () => {
  const A = "teamA" as any;
  const B = "teamB" as any;
  test("same, narrow, widen, team to team", () => {
    expect(moveDirection(undefined, undefined)).toBe("same");
    expect(moveDirection(A, A)).toBe("same");
    expect(moveDirection(A, undefined)).toBe("narrow");
    expect(moveDirection(undefined, A)).toBe("widen");
    expect(moveDirection(A, B)).toBe("widen");
  });
});

describe("reportFolderDrift", () => {
  test("a session working in another workspace's repo is told once, with the command", async () => {
    const w = await world();
    const id = await w.conv();
    expect(await w.drift("sess-jx00001", SIT_REPO)).toEqual({ nudged: true });
    const notes = await w.pending(id);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(`cast migrate move --dir ${SIT_REPO}`);
    expect(notes[0]).toContain("the Union workspace");
    expect(notes[0]).toContain("your personal workspace");
    expect(notes[0]).toContain("Ignore this if you're only reading that repo");
    expect((await w.row(id)).folder_nudge).toMatchObject({ dir: SIT_REPO });
    expect(await w.drift("sess-jx00001", LAB_REPO)).toEqual({ nudged: false, reason: "already_nudged" });
    expect(await w.pending(id)).toHaveLength(1);
  });

  test("a repo in the same workspace says nothing and stamps nothing", async () => {
    const w = await world();
    const id = await w.conv();
    expect(await w.drift("sess-jx00001", `${UNION_REPO}/packages`)).toEqual({ nudged: false, reason: "same_workspace" });
    expect(await w.pending(id)).toHaveLength(0);
    expect((await w.row(id)).folder_nudge).toBeUndefined();
  });

  test("never for a subagent, a worker, the hosted assistant or a team session", async () => {
    const w = await world();
    const parent = await w.conv();
    const subagent = await w.conv({ is_subagent: true, parent_conversation_id: parent });
    const worker = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent });
    const hosted = await w.conv({ agent_type: "codecast" });
    const team = await w.conv();
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: team, team_id: w.ids.union, added_by: w.ids.jason, added_at: 0 } as any);
      await ctx.db.patch(team, { team_owner_team_id: w.ids.union } as any);
    });
    for (const [id, sid] of [[subagent, "sess-jx00002"], [worker, "sess-jx00003"], [hosted, "sess-jx00004"], [team, "sess-jx00005"]] as const) {
      expect(await w.drift(sid, SIT_REPO)).toEqual({ nudged: false, reason: "excluded" });
      expect(await w.pending(id)).toHaveLength(0);
    }
  });

  test("a plain `cast spawn` session is its own session: it is told, and its spawner's move leaves it alone", async () => {
    const w = await world();
    const spawner = await w.conv();
    const spawned = await w.conv({ spawned_by_conversation_id: spawner });
    expect((await w.drift("sess-jx00002", SIT_REPO)).nudged).toBe(true);
    expect(await w.pending(spawned)).toHaveLength(1);
    await w.move("jx00001", SIT_REPO);
    await w.runScheduled("folderMove:hideChildren");
    expect((await w.row(spawned)).is_private).toBe(false);
  });

  test("another person's session is not found", async () => {
    const w = await world();
    await w.conv();
    expect(await w.drift("sess-jx00001", SIT_REPO, ANA)).toEqual({ nudged: false, reason: "not_found" });
  });
});

describe("moveToFolder: narrowing moves now and offers it back", () => {
  test("into personal: folder, visibility, restart, notice and an advisory card", async () => {
    const w = await world();
    const id = await w.conv({ team_visibility: "summary" });
    const res = await w.move("jx00001", SIT_REPO);
    expect(res).toMatchObject({ moved: true, direction: "narrow", dir: SIT_REPO, workspace: "your personal workspace" });
    const r = await w.row(id);
    expect(r.project_path).toBe(SIT_REPO);
    expect(r.git_root).toBe(SIT_REPO);
    expect(visOf(r)).toEqual({ team_id: undefined, is_private: "true", auto_shared: undefined, team_visibility: undefined });
    const cmds = await w.commands(id);
    expect(cmds.map((c) => c.command)).toEqual(["kill_session", "resume_session"]);
    expect(cmds[1].args).toMatchObject({ project_path: SIT_REPO, force_reconstitute: true });
    expect((await w.pending(id)).some((m) => m.includes(`This session moved to ${SIT_REPO} (your personal workspace)`))).toBe(true);
    const card = await w.row(res.card.id);
    expect(card.question).toBe('Moved "Fix the sit timer" to your personal workspace');
    expect(card.options.map((o: any) => o.label)).toEqual(["Keep it there", "Move it back to Union"]);
    expect(card.options[0].description).toBe(`continues in ${SIT_REPO}; Union no longer sees it`);
    expect(card.options[1].description).toBe(`resumes in ${UNION_REPO}; Union sees this session again (its workers stay personal)`);
    expect(card.blocking).toBe(false);
    expect(card.default_option).toBe(0);
    expect(r.folder_move).toMatchObject({ kind: "narrow", from_dir: UNION_REPO, to_dir: SIT_REPO });
  });

  test('"Move it back" restores the old folder and the exact old visibility', async () => {
    const w = await world();
    const id = await w.conv({ team_visibility: "summary" });
    const before = visOf(await w.row(id));
    const res = await w.move("jx00001", SIT_REPO);
    await w.answer(res.card.id, 1);
    const r = await w.row(id);
    expect(r.project_path).toBe(UNION_REPO);
    expect(visOf(r)).toEqual(before);
    expect(r.folder_move).toBeUndefined();
    const resumes = (await w.commands(id)).filter((c) => c.command === "resume_session");
    expect(resumes.at(-1)!.args.project_path).toBe(UNION_REPO);
  });

  test('"Keep it there" and a dismissal leave it moved and clear the pending move', async () => {
    const w = await world();
    const kept = await w.conv();
    const dismissed = await w.conv();
    const a = await w.move("jx00001", SIT_REPO);
    const b = await w.move("jx00002", SIT_REPO);
    await w.answer(a.card.id, 0);
    await w.dismiss(b.card.id, w.ids.jason);
    for (const id of [kept, dismissed]) {
      const r = await w.row(id);
      expect(r.project_path).toBe(SIT_REPO);
      expect(r.is_private).toBe(true);
      expect(r.folder_move).toBeUndefined();
    }
  });

  test("narrowing takes every shared descendant personal, a worker's own subagent included; none restarts", async () => {
    const w = await world();
    const parent = await w.conv();
    const worker = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent });
    const subagent = await w.conv({ is_subagent: true, parent_conversation_id: parent });
    const workersSubagent = await w.conv({ is_subagent: true, parent_conversation_id: worker });
    const anas = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent, user_id: w.ids.ana });
    await w.move("jx00001", SIT_REPO);
    await w.runScheduled("folderMove:hideChildren");
    for (const id of [worker, subagent, workersSubagent]) {
      expect(visOf(await w.row(id))).toEqual({ team_id: undefined, is_private: "true", auto_shared: undefined, team_visibility: "private" });
      expect(await w.commands(id)).toHaveLength(0);
    }
    // Another person's session under it is theirs to share or not.
    expect((await w.row(anas)).is_private).toBe(false);
  });

  test("a worker that was personal stays personal through a narrowing and a move back", async () => {
    const w = await world();
    const parent = await w.conv();
    const shared = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent });
    const personal = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent, team_id: undefined, is_private: true, auto_shared: undefined });
    const personalBefore = visOf(await w.row(personal));
    const res = await w.move("jx00001", SIT_REPO);
    await w.runScheduled("folderMove:hideChildren");
    await w.answer(res.card.id, 1);
    await w.runScheduled("folderMove:hideChildren");
    expect((await w.row(parent)).is_private).toBe(false);
    expect(visOf(await w.row(personal))).toEqual(personalBefore);
    // Moving the parent back shares the parent only: its workers stay personal.
    expect((await w.row(shared)).is_private).toBe(true);
  });
});

describe("moveToFolder: widening waits on the owner's card", () => {
  test("from personal into a team: nothing moves until the owner says Move it", async () => {
    const w = await world();
    const id = await w.conv({ project_path: SIT_REPO, git_root: SIT_REPO, team_id: undefined, is_private: true, auto_shared: undefined });
    const res = await w.move("jx00001", UNION_REPO);
    expect(res).toMatchObject({ moved: false, direction: "widen", waiting_on: "Jason", workspace: "the Union workspace" });
    let r = await w.row(id);
    expect(r.project_path).toBe(SIT_REPO);
    expect(r.is_private).toBe(true);
    expect(await w.commands(id)).toHaveLength(0);
    const card = await w.row(res.card.id);
    expect(card.question).toBe('Move "Fix the sit timer" to Union?');
    expect(card.options.map((o: any) => o.label)).toEqual(["Move it", "Keep it here"]);
    expect(card.options[0].description).toBe(`continues in ${UNION_REPO}; Union sees the whole session`);
    expect(card.options[1].description).toBe(`stays in ${SIT_REPO}, visible as it is now`);
    expect(card.blocking).toBe(true);

    await w.answer(res.card.id, 0);
    r = await w.row(id);
    expect(r.project_path).toBe(UNION_REPO);
    expect(visOf(r)).toEqual({ team_id: String(w.ids.union), is_private: "false", auto_shared: "true", team_visibility: undefined });
    expect(r.folder_move).toBeUndefined();
    expect((await w.commands(id)).map((c) => c.command)).toEqual(["kill_session", "resume_session"]);
  });

  test("team to team is a widening; a teammate can't answer it and the owner still can", async () => {
    const w = await world();
    const id = await w.conv();
    const res = await w.move("jx00001", LAB_REPO);
    expect(res).toMatchObject({ moved: false, direction: "widen", workspace: "the Lab workspace" });
    const card = await w.row(res.card.id);
    expect(card.options[0].description).toBe(`continues in ${LAB_REPO}; Lab sees the whole session and Union no longer does`);
    const before = await w.row(id);
    await expect(w.answer(res.card.id, 0, w.ids.ana)).rejects.toThrow(/Only the session's owner/);
    expect((await w.cliAnswer(res.card.id, 0, ANA)).error).toMatch(/Only the session's owner/);
    await expect(w.dismiss(res.card.id, w.ids.ana)).rejects.toThrow(/Only the session's owner/);
    let r = await w.row(id);
    expect(r.project_path).toBe(UNION_REPO);
    expect(visOf(r)).toEqual(visOf(before));
    expect(await w.commands(id)).toHaveLength(0);
    expect((await w.row(res.card.id)).status).toBe("pending");

    await w.answer(res.card.id, 0);
    r = await w.row(id);
    expect(r.project_path).toBe(LAB_REPO);
    expect(String(r.team_id)).toBe(String(w.ids.lab));
  });

  test("the moved session's own `cast decide answer` can't share it: the card stays pending", async () => {
    const w = await world();
    const id = await w.conv({ project_path: SIT_REPO, git_root: SIT_REPO, team_id: undefined, is_private: true, auto_shared: undefined });
    const res = await w.move("jx00001", UNION_REPO);
    expect((await w.cliAnswer(res.card.id, 0)).error).toMatch(/Only the session's owner/);
    expect((await w.row(res.card.id)).status).toBe("pending");
    const r = await w.row(id);
    expect(r.project_path).toBe(SIT_REPO);
    expect(r.is_private).toBe(true);
    expect(r.folder_move).toMatchObject({ kind: "widen" });
  });

  test("out of team A into team B, A stops seeing the workers too", async () => {
    const w = await world();
    const parent = await w.conv();
    const worker = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent });
    const workersSubagent = await w.conv({ is_subagent: true, parent_conversation_id: worker });
    const res = await w.move("jx00001", LAB_REPO);
    await w.answer(res.card.id, 0);
    await w.runScheduled("folderMove:hideChildren");
    expect(String((await w.row(parent)).team_id)).toBe(String(w.ids.lab));
    for (const id of [worker, workersSubagent]) {
      expect(visOf(await w.row(id))).toEqual({ team_id: undefined, is_private: "true", auto_shared: undefined, team_visibility: "private" });
      expect(await w.commands(id)).toHaveLength(0);
    }
  });

  test("a hidden worker stays hidden through a resume's path restamp and a mapping save", async () => {
    const w = await world();
    const parent = await w.conv();
    const worker = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent });
    await w.move("jx00001", SIT_REPO);
    await w.runScheduled("folderMove:hideChildren");
    // The worker still sits in Union's folder: its daemon reports a new session id from there.
    await w.t.mutation(api.conversations.updateSessionId, { api_token: JASON, conversation_id: worker, session_id: "new-sid", project_path: UNION_REPO, git_root: UNION_REPO });
    expect((await w.row(worker)).is_private).toBe(true);
    // Saving Union's folder mapping again backfills sessions under it.
    await w.t.mutation(internal.users.backfillDirectoryTeamMappingConversations, { user_id: w.ids.jason, path_prefix: UNION_REPO, source: "git_root" });
    const after = await w.row(worker);
    expect(after.is_private).toBe(true);
    expect(after.team_id).toBeUndefined();
  });

  test("a widening never shares a child, a locked-private one included", async () => {
    const w = await world();
    const parent = await w.conv({ project_path: SIT_REPO, git_root: SIT_REPO, team_id: undefined, is_private: true, auto_shared: undefined });
    const locked = await w.conv({ is_subagent: true, parent_conversation_id: parent, spawned_by_conversation_id: parent, team_id: w.ids.union, is_private: true, auto_shared: undefined, team_visibility: "private" });
    const plain = await w.conv({ is_subagent: true, parent_conversation_id: parent, team_id: undefined, is_private: true, auto_shared: undefined });
    const lockedBefore = visOf(await w.row(locked));
    const plainBefore = visOf(await w.row(plain));
    const res = await w.move("jx00001", UNION_REPO);
    await w.answer(res.card.id, 0);
    await w.runScheduled("folderMove:hideChildren");
    expect((await w.row(parent)).is_private).toBe(false);
    expect(visOf(await w.row(locked))).toEqual(lockedBefore);
    expect(visOf(await w.row(plain))).toEqual(plainBefore);
  });

  test('"Keep it here" moves nothing and clears the pending move', async () => {
    const w = await world();
    const id = await w.conv();
    const res = await w.move("jx00001", LAB_REPO);
    await w.answer(res.card.id, 1);
    const r = await w.row(id);
    expect(r.project_path).toBe(UNION_REPO);
    expect(String(r.team_id)).toBe(String(w.ids.union));
    expect(r.folder_move).toBeUndefined();
    expect(await w.commands(id)).toHaveLength(0);
  });
});

describe("moveToFolder: same workspace and refusals", () => {
  test("within one workspace it moves now with no card", async () => {
    const w = await world();
    const id = await w.conv();
    const res = await w.move("jx00001", `${UNION_REPO}/packages/web`);
    expect(res).toMatchObject({ moved: true, direction: "same" });
    expect(res.card).toBeUndefined();
    const r = await w.row(id);
    expect(r.project_path).toBe(`${UNION_REPO}/packages/web`);
    expect(String(r.team_id)).toBe(String(w.ids.union));
    expect(r.folder_move).toBeUndefined();
  });

  test("a session Jason started on Ana's machine moves by Jason's rules, so a folder they share is the same workspace", async () => {
    const w = await world();
    const id = await w.conv({ user_id: w.ids.ana, author_user_id: w.ids.jason });
    const res = await w.move("jx00001", `${UNION_REPO}/packages/web`, ANA);
    expect(res).toMatchObject({ moved: true, direction: "same" });
    expect(res.card).toBeUndefined();
    expect(String((await w.row(id)).team_id)).toBe(String(w.ids.union));
    expect(await w.drift("sess-jx00001", `${UNION_REPO}/packages/mobile`, ANA)).toMatchObject({ nudged: false, reason: "same_workspace" });
  });

  test("refuses a team session, the hosted assistant, a registered session, its own folder, another person's session and a second widening", async () => {
    const w = await world();
    const team = await w.conv();
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: team, team_id: w.ids.union, added_by: w.ids.jason, added_at: 0 } as any);
      await ctx.db.patch(team, { team_owner_team_id: w.ids.union } as any);
    });
    await w.conv({ agent_type: "codecast" });
    await w.conv({ register_only: true });
    await w.conv();
    await w.conv();
    await expect(w.move("jx00001", SIT_REPO)).rejects.toThrow(/team session/);
    await expect(w.move("jx00002", SIT_REPO)).rejects.toThrow(/hosted assistant/);
    await expect(w.move("jx00003", SIT_REPO)).rejects.toThrow(/registered session/);
    await expect(w.move("jx00004", UNION_REPO)).rejects.toThrow(/already in/);
    await expect(w.move("jx00004", SIT_REPO, ANA)).rejects.toThrow(/no session of yours/);
    await w.move("jx00005", LAB_REPO);
    await expect(w.move("jx00005", LAB_REPO)).rejects.toThrow(/already waiting/);
  });

  test("a new move replaces an offer to move back nobody took", async () => {
    const w = await world();
    const id = await w.conv();
    const first = await w.move("jx00001", SIT_REPO);
    const second = await w.move("jx00001", "/code/other");
    expect(second).toMatchObject({ moved: true, direction: "same" });
    expect((await w.row(first.card.id)).status).toBe("withdrawn");
    const r = await w.row(id);
    expect(r.project_path).toBe("/code/other");
    expect(r.folder_move).toBeUndefined();
  });
});
