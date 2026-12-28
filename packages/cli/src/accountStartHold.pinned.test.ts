// A refused start of a trigger's pinned run is written on the session, which whoever may see the session reads: it says
// the account is unavailable and never which. The log keeps the name, and a person's own account is theirs to read.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { refuseAccountStart, releaseAccountStart } from "./accountStartHold.js";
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
    expect(pinned.error).toContain("the account this trigger is pinned to is not available on this machine"); // signed out or not saved: the reader is told only that it cannot be used
    expect([pinned.error, ...pinned.said].join(" ")).not.toContain("gone");
    expect(pinned.logged.join(" ")).toContain("gone");
  });

  test("names a person's own account, which is theirs to read", () => {
    expect(refuse({}).error).toContain('"gone"');
  });
});

describe("the retry of a refused start of a trigger's pinned run", () => {
  const retry = async (more: object) => {
    const said: string[] = [];
    const sync = { setSessionError: async (_id: string, error: string) => { said.push(error); } };
    const conversation = `pinned-retry-${process.pid}-${++n}`;
    refuseAccountStart("cmd1", { conversation_id: "c", agent_type: "claude_code", cc_account: "gone", cc_account_required: true, ...more }, conversation, sync, () => {});
    said.length = 0;
    const held = await releaseAccountStart(conversation, sync, {} as never).catch((err: Error) => err);
    return { said, held: held as Error & { holdReason?: string } };
  };

  test("names no account on the session or in the hold a waiting message reads", async () => {
    const { said, held } = await retry({ cc_pin_fixed: true });
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("the account this trigger is pinned to");
    expect(held.holdReason).toContain("the account this trigger is pinned to");
    expect([...said, held.holdReason].join(" ")).not.toContain("gone");
  });

  test("names a person's own account, which is theirs to read", async () => {
    const { said, held } = await retry({});
    expect(said[0]).toContain('"gone"');
    expect(held.holdReason).toContain('"gone"');
  });
});
