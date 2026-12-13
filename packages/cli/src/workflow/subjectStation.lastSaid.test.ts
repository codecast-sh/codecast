import { describe, expect, test } from "bun:test";
import { lastSaid } from "./subjectStation";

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
    expect(lastSaid(completed, context)).toBeUndefined();
  });

  test("the newest station that printed words speaks; ones that printed nothing are passed over", () => {
    expect(lastSaid(["land", "deploy", "exit"], { "land.output": '{"sha":"abc"}', "deploy.output": "Live: c98b8b5 on backend dp-5336\n" })).toBe("Live: c98b8b5 on backend dp-5336");
    expect(lastSaid(["land", "exit"], { "land.output": "Landed abc on main" })).toBe("Landed abc on main");
  });
});
