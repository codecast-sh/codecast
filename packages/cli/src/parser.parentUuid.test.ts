import { describe, test, expect } from "bun:test";
import { extractParentUuid, detectCliFlags } from "./parser.js";
import { headlessRunStaysOutOfInbox } from "./headlessRuns.js";

// A fresh `claude -p` under codecast's hooks writes the SessionStart hook's
// attachment before the prompt, and the prompt's parentUuid names it. Read as
// fork lineage, that exempted every such run from staying out of the inbox:
// one user got a card for each `claude -p "ok"` a local tool ran (ct-106659).
describe("extractParentUuid - lineage leaves the file", () => {
  const line = (o: Record<string, unknown>) => JSON.stringify(o);
  const headlessOk = [
    line({ type: "queue-operation", operation: "enqueue", sessionId: "s1" }),
    line({ type: "attachment", uuid: "hook-1", parentUuid: null, attachment: { type: "hook_success" }, sessionId: "s1" }),
    line({ type: "user", uuid: "u1", parentUuid: "hook-1", entrypoint: "sdk-cli", sessionId: "s1", message: { role: "user", content: "ok" } }),
    line({ type: "attachment", uuid: "env-1", parentUuid: "u1", attachment: { type: "environment" }, sessionId: "s1" }),
  ].join("\n");

  test("a hook attachment in the same file is not a parent", () => {
    expect(extractParentUuid(headlessOk)).toBeUndefined();
  });

  test("so a fresh headless run stays out of the inbox", () => {
    expect(headlessRunStaysOutOfInbox({
      headless: !!detectCliFlags(headlessOk)?.includes("--print"),
      forkOrHandoff: !!extractParentUuid(headlessOk),
    })).toBe(true);
  });

  test("a resume into a new file keeps the message it continues from, through the hook line", () => {
    const resumed = [
      line({ type: "attachment", uuid: "hook-2", parentUuid: "old-last-msg", attachment: { type: "hook_success" } }),
      line({ type: "user", uuid: "u2", parentUuid: "hook-2", message: { role: "user", content: "go on" } }),
    ].join("\n");
    expect(extractParentUuid(resumed)).toBe("old-last-msg");
  });

  test("a first user line pointing outside the file is lineage as before", () => {
    expect(extractParentUuid(line({ type: "user", uuid: "u3", parentUuid: "elsewhere", message: { role: "user", content: "hi" } }))).toBe("elsewhere");
  });

  test("a self-referencing chain ends without lineage", () => {
    const cyclic = [
      line({ type: "attachment", uuid: "a", parentUuid: "b" }),
      line({ type: "attachment", uuid: "b", parentUuid: "a" }),
      line({ type: "user", uuid: "u4", parentUuid: "a", message: { role: "user", content: "x" } }),
    ].join("\n");
    expect(extractParentUuid(cyclic)).toBeUndefined();
  });
});
