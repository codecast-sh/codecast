import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { triggerAgentLabel } from "@codecast/shared/contracts/triggerAgent";
import { TriggerRunsOn } from "../triggers/TriggerRunsOn";

// Who pays for a trigger's runs, as the page and the list say it: the owner reads the pin of whichever client the trigger
// runs, a teammate only that there is one.
const text = (task: Parameters<typeof TriggerRunsOn>[0]["task"]) => renderToStaticMarkup(<TriggerRunsOn task={task} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("Runs on", () => {
  test("names an OpenCode profile and a Claude one for their owner, and an account", () => {
    expect(text({ opencode_profile: "go" })).toContain("profile go");
    expect(text({ claude_profile: "claude-go" })).toContain("profile claude-go");
    expect(text({ cc_account: "work" })).toContain("account work");
  });

  test("says only that a teammate's trigger is pinned, whatever it is pinned to, and says nothing for an unpinned one", () => {
    expect(text({ pinned: true })).toBe("Runs on Pinned by its owner");
    expect(text({})).toBe("");
  });

  test("the agent line leaves the pin to its own line, for every kind of pin", () => {
    const row = { agent_type: "opencode", opencode_profile: "go" };
    expect(triggerAgentLabel(row, { pin: false })).toBe("opencode/default");
    expect(triggerAgentLabel(row)).toBe("opencode/default (profile go)");
  });
});
