import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { createRunConversation, liveRunTasks, runLink, triggerPromptKey } from "./triggerPane.js";

// A run of any client but Claude has no session id the scheduler could name, so its transcript is tied to its trigger
// by the prompt it was started with: the first user message of the transcript.
afterEach(() => liveRunTasks.clear());

describe("runLink", () => {
  it("links a transcript whose first user message is the run's prompt, whatever the client", () => {
    liveRunTasks.set(triggerPromptKey("Check CI"), { taskId: "agent_tasks_1", at: Date.now() });
    const messages = [{ role: "system", content: "x" }, { role: "user", content: "Check CI" }, { role: "assistant", content: "ok" }];
    expect(runLink("sess-1", messages)).toEqual({ agentTaskId: "agent_tasks_1" });
    // Once matched the session is known: later syncs of it stay linked without the prompt.
    expect(runLink("sess-1", [])).toEqual({ agentTaskId: "agent_tasks_1" });
  });

  it("leaves a session that is not a run alone", () => {
    liveRunTasks.set(triggerPromptKey("Check CI"), { taskId: "agent_tasks_1", at: Date.now() });
    expect(runLink("sess-2", [{ role: "user", content: "Something else" }])).toEqual({});
    expect(runLink("sess-3", [])).toEqual({});
  });
});

describe("createRunConversation", () => {
  it("creates the conversation with the trigger's id when the transcript is a run's, and unchanged when it is not", () => {
    liveRunTasks.set(triggerPromptKey("Check CI"), { taskId: "agent_tasks_1", at: Date.now() });
    const sent: unknown[] = [];
    const sync = { createConversation: (args: { userId: string; sessionId: string; agentTaskId?: string }) => { sent.push(args); return "conv"; } };
    expect(createRunConversation(sync, [{ role: "user", content: "Check CI" }], { userId: "u1", sessionId: "s1", agentType: "gemini" })).toBe("conv");
    createRunConversation(sync, [{ role: "user", content: "Something else" }], { userId: "u1", sessionId: "s2", agentType: "gemini" });
    expect(sent).toEqual([{ userId: "u1", sessionId: "s1", agentType: "gemini", agentTaskId: "agent_tasks_1" }, { userId: "u1", sessionId: "s2", agentType: "gemini" }]);
  });
});

describe("every client's transcript create carries the link", () => {
  const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  // The text of each create call: from its opening to the line that closes its argument object.
  const bodies = (opener: string) => src.split(opener).slice(1).map((rest) => rest.slice(0, rest.indexOf("\n          });") > -1 ? Math.min(rest.indexOf("\n          });"), rest.indexOf("\n        });") > -1 ? rest.indexOf("\n        });") : Infinity, rest.indexOf("\n      });") > -1 ? rest.indexOf("\n      });") : Infinity) : 600));

  it("daemon.ts creates each local client's transcript conversation through createRunConversation", () => {
    const linked = bodies("createRunConversation(syncService, ");
    expect(linked).toHaveLength(10);
    for (const client of ['agentType: "cursor"', 'agentType: "gemini"', 'agentType: "opencode"', 'agentType: "codex"', "agentType: client"]) {
      expect(linked.some((body) => body.includes(client))).toBe(true);
    }
  });

  it("and no other create call there names one of those clients without the link", () => {
    for (const body of bodies("syncService.createConversation(")) {
      for (const client of ['agentType: "cursor"', 'agentType: "gemini"', 'agentType: "opencode"']) expect(body.includes(client)).toBe(false);
    }
  });
});
