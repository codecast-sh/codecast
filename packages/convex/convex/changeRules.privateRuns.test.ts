// A run out of private work is private from its first line, whether or not its repository records changes (docs/architecture/changes.md CH14).
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { LIVE, setUp } from "./changeRules.testkit";
import { REPO } from "./codeChanges.testkit";
import { buildPathRestampUpdate, checkConversationAccess } from "./privacy";

describe("who reads a run's sessions", () => {
  // ct-122747: a run whose repository records no changes took the folder's sharing, and its driver was the team's to read.
  test("a run out of private work keeps its log and its stations private from their first line, change or none; its starter reads them", async () => {
    const w = await setUp();
    await w.run((db) => db.insert("directory_team_mappings", { user_id: w.ann, path_prefix: "/work/app", team_id: w.team, auto_share: true, created_at: 0 }));
    await w.switchTo("off");
    const hidden = { is_private: true, team_visibility: "private" };
    const runOf = async (more: Record<string, unknown>, start: (more: Record<string, unknown>) => Promise<any> = (m) => w.oldCast({ branch: undefined, ...m })) => {
      const { run_id } = await start({ project_path: "/work/app", ...more });
      const run = await w.get(run_id), log = await w.get(run.primary_conversation_id);
      const hand = await w.t.mutation(api.spawn.createSessionFromCli, { api_token: w.tokenOf(w.ann), prompt: "Review it", project_path: "/work/app", parent_session: String(log._id), workflow_station: true } as any) as any;
      const station = await w.get(hand.conversation_id);
      const reads = (who: any) => w.on(async (ctx) => Promise.all([log, station].map((c) => checkConversationAccess(ctx, who, c).then((level) => level !== "denied"))));
      return { run, sessions: [log, station], mine: await reads(w.ann), team: await reads(w.bob) };
    };
    const task = async (session?: any) => { const id = await w.task(w.ann); if (session) await w.run((db) => db.patch(session, { active_task_id: id })); return { id, ref: await w.ref(id) }; };

    const open = await w.session(w.ann, { is_private: false, team_visibility: "full" }), own = await w.session(w.ann, hidden);
    const shared = await runOf({ task_id: (await task()).ref, spawner_session: open });
    expect([shared.run.change_id, shared.mine, shared.team]).toEqual([undefined, [true, true], [true, true]]);

    const handedOff = await task();
    await w.run((db) => db.insert("task_comments", { task_id: handedOff.id, author: "agent", text: "Handoff: done\nReady", comment_type: "review", conversation_id: own, created_at: 1 } as any));
    const starts = {
      "from a private session": { task_id: (await task()).ref, spawner_session: own },
      "on no task": { task_id: undefined, spawner_session: own },
      "on a task a private session is bound to": { task_id: (await task(await w.session(w.ann, hidden))).ref, spawner_session: open },
      "on a task a private session handed off": { task_id: handedOff.ref, spawner_session: open },
    };
    for (const [how, start] of Object.entries(starts)) {
      const got = await runOf(start);
      expect([how, got.mine, got.team]).toEqual([how, [true, true], [false, false]]);
      for (const c of got.sessions) {
        expect(c).toMatchObject(hidden);
        // The folder's rule, asked again once the path is known, opens neither.
        expect(buildPathRestampUpdate(c, [{ path_prefix: "/work/app", team_id: w.team, auto_share: true } as any], "/work/app")).toBeNull();
      }
      // A run on a task is read where the task is; one on none is its starter's alone.
      expect(got.run.workspace).toBe(start.task_id ? w.teamKey : `user:${w.ann}`);
    }

    // A start that names only its change, or its branch, has its task from the change, and that task's sessions count too.
    await w.switchTo("on");
    for (const [n, session] of [own, open].entries()) {
      const branch = `codecast/linked-${n}`, linked = await task(session);
      const first = await w.cast({ branch, task_id: linked.ref, spawner_session: open });
      const again = {
        "by its change": (m: Record<string, unknown>) => w.create({ ...m, change_id: first.change.short_id }),
        "by its branch": (m: Record<string, unknown>) => w.create({ ...m, branch, repository: REPO, find: { source: "branch", branch, repository: REPO, project_path: "/work/app" } }),
      };
      for (const [how, begin] of Object.entries(again)) {
        for (const run of await w.all("workflow_runs")) if (String(run.change_id) === String(first.change.change_id) && LIVE.has(run.status)) await w.stop(run._id);
        const got = await runOf({ spawner_session: open }, begin);
        expect([how, String(got.run.change_id), String(got.run.task_id)]).toEqual([how, String(first.change.change_id), String(linked.id)]);
        expect([how, got.mine, got.team]).toEqual([how, [true, true], session === own ? [false, false] : [true, true]]);
      }
    }
  });
});
