import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { parseWorkflowFile } from "./parser";
import { lastSaid } from "./subjectStation";

const change = parseWorkflowFile(path.join(import.meta.dir, "templates", "change.cast"));

describe("lastSaid: the words a run's end message carries", () => {
  test("a station that answered in JSON after an older station's words ends the run on its label, not the older words", () => {
    // Union's land segment: Person approved said "shipped <the approved commit>", main moved, the retest and Merge
    // landed a newer commit and printed only their JSON records.
    const completed = ["approved", "merge", "retest", "merge", "landed", "exit"];
    const context = {
      "approved.output": "shipped 080270a8d5",
      "retest.output": '{"green":true}',
      "merge.output": '{"sha":"0a28bd30aa","branch":"nopr-landing"}',
    };
    expect(lastSaid({ nodes: new Map() }, completed, context)).toBeUndefined();
  });

  test("the Ship flow ends on Go live's words, past the deploy segment's own exit step", () => {
    // Go live is direct_deploy__wait; direct_deploy__live is the segment's exit step, which only says which exit it took.
    expect(change.nodes.get("direct_deploy__live")?.segment_exit).toBe("done");
    const completed = ["land", "direct_deploy__wait", "direct_deploy__live", "exit"];
    const context = {
      "land.output": '{"sha":"c98b8b5"}',
      "direct_deploy__wait.output": "Live: c98b8b5 on backend dp-5336\n",
      "direct_deploy__live.output": '{"exit": "live"}',
    };
    expect(lastSaid(change, completed, context)).toBe("Live: c98b8b5 on backend dp-5336");
  });
});
