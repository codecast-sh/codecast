import { expect, test } from "bun:test";
import { wrapClaudeArgs } from "./claudeWrapperSession.js";

const NEW = "99999999-9999-4999-8999-999999999999";
const ID = "cccccccc-3333-4333-8333-cccccccccccc";
const wrap = (...args: string[]) => wrapClaudeArgs(args, () => NEW);

test("a fresh start gets a new id in front of its own arguments", () => {
  for (const args of [[], ["--model", "opus"], ["-p", "hello"], ["--dangerously-skip-permissions"], ["fix the build"], ["--", "--continue"], ["-d", "-n", "work"]]) {
    expect(wrap(...args)).toEqual({ args: ["--session-id", NEW, ...args], sessionId: NEW });
  }
});

test("a named session keeps its id and its arguments", () => {
  for (const args of [["--session-id", ID], [`--session-id=${ID}`], ["--resume", ID], [`--resume=${ID}`], ["-r", ID], ["--model", "opus", "-r", ID.toUpperCase()]]) {
    expect(wrap(...args)).toEqual({ args, sessionId: ID });
  }
});

test("a fork is a new session, whose id is ours unless one is given", () => {
  for (const args of [["--resume", ID, "--fork-session"], ["--continue", "--fork-session"], ["-r", "--fork-session"]]) {
    expect(wrap(...args)).toEqual({ args: ["--session-id", NEW, ...args], sessionId: NEW });
  }
  const pinned = ["--resume", ID, "--fork-session", "--session-id", "dddddddd-4444-4444-8444-dddddddddddd"];
  expect(wrap(...pinned)).toEqual({ args: pinned, sessionId: "dddddddd-4444-4444-8444-dddddddddddd" });
});

test("where only claude knows the session, nothing is added and no id is claimed", () => {
  for (const args of [["-c"], ["--continue"], ["-pc", "go on"], ["-r"], ["--resume"], ["--resume", "billing"], ["-r", "--model", "opus"], ["--from-pr", "12"], ["--session-id", "not-an-id"],
    ["mcp", "list"], ["--debug", "doctor"], ["update"], ["--version"], ["-h"], ["--cloud", "a task"], ["--teleport"], ["--bg", "a task"]]) {
    expect(wrap(...args)).toEqual({ args, sessionId: null });
  }
});
