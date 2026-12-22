// A refused start of a trigger's pinned run is written on the session, which whoever may see the session reads: it says
// the account is unavailable and never which. The log keeps the name, and a person's own account is theirs to read.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { refuseAccountStart } from "./accountStartHold.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";

let dir: IsolatedCodecastDir;
let n = 0;
beforeEach(() => { dir = isolateCodecastDir(); });
afterEach(() => dir.restore());

const refuse = (more: object) => {
  const said: string[] = [];
  const logged: string[] = [];
  const sync = { setSessionError: async (_id: string, error: string) => { said.push(error); } };
  const args = { conversation_id: "c", agent_type: "claude_code", cc_account: "gone", cc_account_required: true, ...more };
  // A refusal this process recorded is held in memory for its life, so each test's conversation is its own.
  const error = refuseAccountStart("cmd1", args, `pinned-conv-${process.pid}-${++n}`, sync, (line) => logged.push(line));
  return { error, said, logged };
};

describe("a refused start of a trigger's pinned run", () => {
  test("names no account on the session, and the log keeps it", () => {
    const pinned = refuse({ cc_pin_fixed: true });
    expect(pinned.error).toContain("the account this trigger is pinned to");
    expect([pinned.error, ...pinned.said].join(" ")).not.toContain("gone");
    expect(pinned.logged.join(" ")).toContain("gone");
  });

  test("names a person's own account, which is theirs to read", () => {
    expect(refuse({}).error).toContain('"gone"');
  });
});
