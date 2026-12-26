import { describe, expect, test } from "bun:test";
import { chatSendOrigin, commentSession, personEnv, sessionIdFromAgentArgs, sessionIdFromEnv, workOriginStamp } from "./sessionIdentity.js";

describe("chatSendOrigin", () => {
  test.each([
    ["CLAUDE_CODE_SESSION_ID", "claude-session"],
    ["CODEX_THREAD_ID", "native-codex-thread"],
    ["CODEX_SESSION_ID", "codex-session"],
    ["GROK_SESSION_ID", "grok-session"],
    ["ANTIGRAVITY_CONVERSATION_ID", "antigravity-session"],
    ["CODECAST_SESSION_ID", "codecast-session"],
    ["CODECAST_MANAGED_SESSION", "managed-session"],
  ])("personifies chat sent with %s", (key, sessionId) => {
    expect(chatSendOrigin({ [key]: sessionId })).toEqual({
      origin: "agent",
      origin_session_id: sessionId,
    });
  });

  test("leaves a human shell unstamped", () => {
    expect(chatSendOrigin({})).toEqual({});
  });

  test("a Grok shell names its own session, not the conversation id beside it", () => {
    expect(sessionIdFromEnv({
      GROK_SESSION_ID: "01a1d23a-bcff-7360-8706-704c8fb3fed1",
      CODECAST_CONVERSATION_ID: "jx75w1xw88hqbkwryzqtt4j2v98j4yyk",
    })).toBe("01a1d23a-bcff-7360-8706-704c8fb3fed1");
  });

  test("an Antigravity shell names its own conversation uuid, not the codecast conversation id beside it", () => {
    expect(sessionIdFromEnv({
      ANTIGRAVITY_CONVERSATION_ID: "c0188cfd-10da-44b7-b9f6-9ae9115065d0",
      CODECAST_CONVERSATION_ID: "jx79m4hgj428h4hp1s84nbp86h8mn4w3",
    })).toBe("c0188cfd-10da-44b7-b9f6-9ae9115065d0");
  });

  test("uses the native Codex thread before legacy wrapper identifiers", () => {
    expect(sessionIdFromEnv({
      CODEX_THREAD_ID: "current-thread",
      CODEX_SESSION_ID: "old-thread",
      CODECAST_SESSION_ID: "wrapper-thread",
      CODECAST_MANAGED_SESSION: "managed-thread",
    })).toBe("current-thread");
  });
});

describe("workOriginStamp", () => {
  test("a detected session is agent work bound to that conversation, even with --human", () => {
    expect(workOriginStamp({ sessionId: "sess-1", stdoutIsTTY: true, human: true })).toEqual({
      source: "agent",
      conversation_id: "sess-1",
    });
  });

  test("a person at a terminal is human", () => {
    expect(workOriginStamp({ sessionId: null, stdoutIsTTY: true })).toEqual({ source: "human" });
  });

  test("--human is positive evidence without a TTY", () => {
    expect(workOriginStamp({ sessionId: null, stdoutIsTTY: false, human: true })).toEqual({ source: "human" });
  });

  test("a missed session with piped output stays off the shelf", () => {
    expect(workOriginStamp({ sessionId: null, stdoutIsTTY: false })).toEqual({ source: "agent" });
    expect(workOriginStamp({ sessionId: null })).toEqual({ source: "agent" });
  });
});

describe("personEnv", () => {
  test("drops every variable that ties a command to an agent session, and keeps the rest", () => {
    const env = { CLAUDE_CODE_SESSION_ID: "s1", CODEX_THREAD_ID: "t", CODEX_SESSION_ID: "c", ANTIGRAVITY_CONVERSATION_ID: "a", CODECAST_SESSION_ID: "w", CODECAST_MANAGED_SESSION: "m", CODECAST_RUN_CONVERSATION_ID: "conv_run", CODECAST_TASK_ID: "ct-1", CODECAST_PLAN_ID: "pl-1", CODECAST_CWD: "/x", PATH: "/bin", HOME: "/h" };
    const out = personEnv(env);
    expect(out).toEqual({ PATH: "/bin", HOME: "/h" });
    expect(sessionIdFromEnv(out)).toBeNull();
    expect(commentSession(null, out)).toBeNull();
  });
});

// ct-100734: a line station's comments posted with no session, read as the person's own words and were relayed into the working session as theirs.
describe("commentSession", () => {
  test("a station's script signs as its run, ahead of any session found by looking", () => {
    expect(commentSession(null, { CODECAST_RUN_CONVERSATION_ID: "conv_run" })).toBe("conv_run");
    expect(commentSession("ancestor-session", { CODECAST_RUN_CONVERSATION_ID: "conv_run" })).toBe("conv_run");
  });

  test("an agent session the environment names signs as itself, inside a station too", () => {
    expect(commentSession(null, { CODECAST_RUN_CONVERSATION_ID: "conv_run", CLAUDE_CODE_SESSION_ID: "s1" })).toBe("s1");
  });

  test("outside a run it is the session found by looking, or none", () => {
    expect(commentSession("found", {})).toBe("found");
    expect(commentSession(null, { CODECAST_RUN_CONVERSATION_ID: "" })).toBeNull();
  });
});

describe("sessionIdFromAgentArgs", () => {
  const ID = "5466c745-527d-41f6-9ccc-b3c892e13da9";
  test.each([
    `claude --session-id ${ID} --model opus`,
    `claude --output-format stream-json --session-id=${ID} --permission-mode=bypassPermissions`,
    `claude --permission-prompt-tool=stdio --resume=${ID} --permission-mode=bypassPermissions`,
    `claude --resume ${ID}`,
  ])("reads the session out of %s", (args) => {
    expect(sessionIdFromAgentArgs(args)).toBe(ID);
  });

  test("a command line that names no session gives none", () => {
    expect(sessionIdFromAgentArgs("claude --output-format stream-json --settings {}")).toBeNull();
  });
});
