import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { liveRunTasks, runLink, triggerPromptKey } from "./triggerPane.js";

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

describe("every client's transcript create carries the link", () => {
  it("daemon.ts spreads runLink into each createConversation of a local client", () => {
    const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
    const calls = [...src.matchAll(/createConversation\((\{[\s\S]*?\n\s*\}|\w+)\)/g)].map((m) => m[0]);
    const byClient = (c: string) => calls.filter((call) => call.includes(`agentType: ${c},`));
    for (const client of ['"cursor"', '"gemini"', '"opencode"', '"codex"', "client"]) {
      const found = byClient(client);
      expect(found.length).toBeGreaterThan(0);
      for (const call of found) {
        // The Claude and Codex ingests that carry a link of their own build it in createParams.
        expect(call.includes("runLink(") || call.includes("createParams")).toBe(true);
      }
    }
  });
});
