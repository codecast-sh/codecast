import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isolateCodecastDirEachTest } from "../test-helpers/codecastDir";
import { unresolvedInbox } from "../test-helpers/stoppedRow";
import { parseWorkflowSource } from "./parser";
import { checkpointPath, readCheckpoint } from "./runResume";
import { lineRunDir, runSlug, runWorkflow } from "./runner";

isolateCodecastDirEachTest("resume-visit-");

for (const presenter of [false, true]) {
  for (const completed of [false, true]) {
    for (const checkpoint of ["with id", "without id", "none"]) {
      for (const session of ["open", "reopened", "stopped", "missing", "unreadable"]) {
        const title = [presenter ? "presenter" : "ordinary", completed ? "completed" : "unfinished", checkpoint, session].join(" / ");
        test(title, async () => {
          const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "resume-visit-"));
          execFileSync("git", ["init", "-q", cwd]);
          const graph = parseWorkflowSource(`digraph visit {
            start [shape=Mdiamond]
            build [backend=session, agent=codex, prompt="do the work"]
            exit [shape=Msquare]
            start -> build
            ${presenter ? 'decide [shape=hexagon, asker=build, prompt="Proceed?"]\n build -> decide\n decide -> exit [label="[S] Ship"]' : "build -> exit"}
          }`);
          const dir = lineRunDir(cwd, runSlug(graph, { task_id: "ct-9" }, "run"));
          const file = checkpointPath(dir, "probe");
          if (checkpoint !== "none") {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, JSON.stringify({
              run_id: "probe", at: 1, node_id: completed ? "exit" : "build", started: true,
              visit_counts: {}, completed: completed ? ["build"] : [], node_outcomes: {},
              context: checkpoint === "with id" ? { "build.conversation_id": "jx7hand1", "build.session_id": "jx7hand" } : {},
            }));
          }
          const original = globalThis.fetch;
          const log = console.log;
          let killed = false;
          let sent = 0;
          let spawned = 0;
          let reads = 0;
          const reply = (body: unknown) => Response.json(body);
          console.log = () => {};
          globalThis.fetch = (async (url: any, init: any) => {
            const route = new URL(url).pathname;
            const b = JSON.parse(init.body);
            if (route === "/cli/spawn") {
              spawned++;
              return reply({ conversation_id: "jx7next1", short_id: "jx7next" });
            }
            if (route === "/cli/inbox") {
              const old = b.session_ids[0] !== "jx7next1";
              if (old && session === "unreadable") return new Response("refused", { status: 403 });
              if (old && session === "missing") return reply(unresolvedInbox());
              const stopped = old && !sent && (killed || session === "stopped");
              const working = old && !sent && session === "open" && ++reads === 1;
              return reply({ sessions: [{
                id: old ? "jx7hand1" : "jx7next1", is_live: !stopped, is_killed: stopped, message_count: 10,
                work_state: working ? "working" : "done", agent_status: working ? "working" : "idle",
                thread_state_status: working ? "working" : "done",
                stopped: stopped ? { at: 1, run_id: "probe", gone_at: 2 } : null,
              }] });
            }
            if (route === "/cli/sessions/kill") killed = true;
            if ((session === "missing" || session === "unreadable") && (b.to || b.session) && (b.to ?? b.session) !== "jx7next1") return new Response("unavailable", { status: 403 });
            if (route === "/cli/messages/send") sent++;
            if (route === "/cli/sessions/state/get") {
              const old = b.session !== "jx7next1" && !sent && session === "reopened";
              return reply({ state: old ? "old answer" : "new answer", status: "done", at: old || (!sent && b.session !== "jx7next1") ? 1 : 5 });
            }
            if (route === "/cli/workflow-runs/poll-gate") return reply({ status: "running", gate_response: "S" });
            return reply({ ok: true });
          }) as typeof fetch;
          try {
            const result = await runWorkflow(graph, {
              cwd, taskId: "ct-9", runId: "probe", runSession: "conv_run", apiToken: "tok", convexSiteUrl: "https://convex.test",
              pollIntervalMs: 1, reviveGraceMs: 5, presenterGraceMs: 10,
              resume: { status: "running", current_node_id: "build", visits_reset_at: 3,
                node_statuses: [{ node_id: "build", status: completed ? "completed" : "failed", session_id: "jx7hand" }] },
            });
            const output = readCheckpoint(dir, "probe")?.context["build.output"]?.split("\n").at(-1);
            const actual = [result, spawned, sent, output].join("/");
            // Pin main's behavior until ct-117766 changes how a resume uses the prior session.
            const known = checkpoint === "with id" && session !== "missing" && session !== "unreadable";
            const reuse = known && !completed && (session === "open" || session === "reopened");
            const rebrief = known && presenter && !reuse;
            const expected = ["completed", reuse || rebrief ? 0 : 1, rebrief ? 1 : 0, reuse && session === "reopened" ? "old answer" : "new answer"].join("/");
            expect(actual).toBe(expected);
          } finally {
            globalThis.fetch = original;
            console.log = log;
            fs.rmSync(cwd, { recursive: true, force: true });
          }
        });
      }
    }
  }
}
