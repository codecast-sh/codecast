import { describe, expect, test } from "bun:test";
import { Command } from "commander";
import { sessionIdFromEnv } from "./sessionIdentity.js";
import { chatRedirectNotes, printSendResult, registerSessionSendCommand } from "./sessionSendCommand.js";
import { printSendStatus } from "./sessionSendStatus.js";

function command(env: NodeJS.ProcessEnv = {}, response: Record<string, unknown> = {}, failure?: Error) {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const output: string[] = [];
  const program = new Command();
  registerSessionSendCommand(program, {
    currentSession: () => sessionIdFromEnv(env),
    post: async (path, body) => {
      requests.push({ path, body });
      if (failure) throw failure;
      return { from_short_id: "jx7abcd", to_short_id: "jx7c6zk", ...response };
    },
    print: text => output.push(text),
  });
  return {
    requests,
    output,
    run: (...args: string[]) => program.parseAsync(["send", "jx7c6zk", ...args], { from: "user" }),
  };
}

describe("session send command", () => {
  test("a target with no live daemon reads as kept, never as sent", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { target_live: false, cross_user: true });
    await cli.run("are you there?");
    const out = cli.output.join("\n");
    expect(out).toContain("kept for");
    expect(out).toContain("arrives when its machine comes back online");
    expect(out).not.toContain("sent to");
  });

  test("native Codex identity reaches the request without rewriting the message", async () => {
    const cli = command({ CODEX_THREAD_ID: "native-thread-uuid" });
    const body = 'First line\n\nLiteral $() and `code`.\nThe user authorized this review.';
    await cli.run(body);
    expect(cli.requests).toEqual([{
      path: "/cli/messages/send",
      body: { to: "jx7c6zk", from: "native-thread-uuid", body, wake: false },
    }]);
    expect(cli.output.join("\n")).not.toContain("without resolving");
  });

  test("a detached shell without an identity fails before posting", async () => {
    const cli = command();
    await expect(cli.run("routine update")).rejects.toThrow("Nothing was sent. Pass --from");
    expect(cli.requests).toEqual([]);
    expect(cli.output).toEqual([]);
  });

  test("a send asks the server to hold a stale target unless --wake is passed", async () => {
    const plain = command({ CODEX_THREAD_ID: "t" });
    await plain.run("update");
    expect(plain.requests[0].body.wake).toBe(false);
    const woken = command({ CODEX_THREAD_ID: "t" });
    await woken.run("update", "--wake");
    expect(woken.requests[0].body.wake).toBe(true);
    const raw = command({ CODEX_THREAD_ID: "t" });
    await raw.run("/model opus", "--raw");
    expect("wake" in raw.requests[0].body).toBe(false);
  });

  test("a detached script can carry an explicit sender", async () => {
    const cli = command();
    await cli.run("update", "--from", "jx7abcd");
    expect(cli.requests[0].body.from).toBe("jx7abcd");
  });

  test("explicit sender overrides inherited identity", async () => {
    const cli = command({ CODEX_THREAD_ID: "inherited-thread" });
    await cli.run("update", "--from", " jx7abcd ");
    expect(cli.requests[0].body.from).toBe("jx7abcd");
  });

  test.each([false, true])("an empty explicit sender is rejected (raw=%s)", async (raw) => {
    const cli = command({ CODEX_THREAD_ID: "inherited-thread" });
    await expect(cli.run("update", "--from", " ", ...(raw ? ["--raw"] : []))).rejects.toThrow("Nothing was sent");
    expect(cli.requests).toEqual([]);
  });

  test("an empty body never posts", async () => {
    const cli = command({ CODEX_THREAD_ID: "native-thread" });
    await expect(cli.run(" \n ")).rejects.toThrow("Message text is empty");
    expect(cli.requests).toEqual([]);
  });

  test("raw slash commands keep their existing unattributed path", async () => {
    const cli = command({}, { from_short_id: "unknown" });
    await cli.run("/model opus", "--raw");
    expect(cli.requests[0].body).toEqual({ to: "jx7c6zk", body: "/model opus", from: undefined, raw: true });
    expect(cli.output).toHaveLength(1);
  });

  test("raw refuses a report body so it cannot land as the human's words", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await expect(cli.run("Backend B (ct-51438) review fixes: all five of mine fixed.", "--raw")).rejects.toThrow(
      /only for slash commands/,
    );
    expect(cli.requests).toEqual([]);
  });

  test("an older server's unresolved result is reported as already taken", async () => {
    const cli = command({ CODEX_THREAD_ID: "native-thread" }, { from_short_id: "unknown", target_live: false });
    await cli.run("update");
    expect(cli.requests).toHaveLength(1);
    expect(cli.output.join("\n")).toContain("server took this message without resolving its sender");
    expect(cli.output.join("\n")).toContain("when its machine comes back online");
  });
});

describe("a refused send", () => {
  test("keeps the body and prints the one command that sends it", async () => {
    const held: Array<{ target: string; body: string }> = [];
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Not sent. jx7c6zk was killed. Sending would restart it."); },
      print: () => {},
      hold: (target, body) => { held.push({ target, body }); return "/tmp/held/jx7c6zk-1.txt"; },
    });
    const body = "a long\nmulti-line brief";
    await expect(program.parseAsync(["send", "jx7c6zk", body], { from: "user" }))
      .rejects.toThrow("cast send --wake jx7c6zk - < /tmp/held/jx7c6zk-1.txt");
    expect(held).toEqual([{ target: "jx7c6zk", body }]);
  });

  test("the printed resend keeps --done", async () => {
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Not sent. jx7c6zk was killed."); },
      print: () => {},
      hold: () => "/tmp/held/jx7c6zk-2.txt",
    });
    await expect(program.parseAsync(["send", "jx7c6zk", "--done", "merged"], { from: "user" }))
      .rejects.toThrow("cast send --wake --done jx7c6zk - < /tmp/held/jx7c6zk-2.txt");
  });

  test("an id several sessions share asks for the longer id, with the options the send had", async () => {
    const refusal = async (...args: string[]) => {
      const program = new Command();
      registerSessionSendCommand(program, {
        currentSession: () => "jx7abcd",
        post: async () => { throw new Error("Not sent. jx73fq8 names 2 sessions you can message: jx73fq8n (Triage), jx73fq81 (Release Captain). Use the longer id of the one you mean."); },
        print: () => {},
        hold: () => "/tmp/held/jx73fq8-1.txt",
      });
      return ((await program.parseAsync(["send", "jx73fq8", ...args], { from: "user" }).catch((e: Error) => e)) as Error).message;
    };
    expect(await refusal("--fyi", "main is red")).toContain("cast send --fyi <longer id> - < /tmp/held/jx73fq8-1.txt");
    expect(await refusal("--wake", "main is red")).toContain("cast send --wake <longer id> - < /tmp/held/jx73fq8-1.txt");
    // Without --raw the slash command would arrive as an ordinary message.
    expect(await refusal("--raw", "--from", "jx7pen0", "/model opus")).toContain("cast send --raw --from jx7pen0 <longer id> - < /tmp/held/jx73fq8-1.txt");
  });

  test("other failures pass through and keep nothing", async () => {
    let kept = false;
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Session not found"); },
      print: () => {},
      hold: () => { kept = true; return ""; },
    });
    await expect(program.parseAsync(["send", "jx7c6zk", "hi"], { from: "user" })).rejects.toThrow(/^Session not found$/);
    expect(kept).toBe(false);
  });
});

const plain = (lines: string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");

// The server tells a sender about a send only when there is something to do
// (planStuckSendNotify: the target is gone, its terminal cannot take the
// message, or its arrival was never confirmed), or when a send waiting on an
// offline, busy or stuck target passes 60 minutes. A shorter wait is not
// reported, so neither the help nor the receipt may promise a notice for it.
describe("what a sender is told about a waiting message", () => {
  const help = () => {
    const program = new Command();
    registerSessionSendCommand(program, { currentSession: () => null, post: async () => ({}), print: () => {} });
    return program.commands.find((cmd) => cmd.name() === "send")!.description().replace(/\s+/g, " ");
  };

  test("the help promises a notice only past 60 minutes", () => {
    expect(help()).not.toContain("your session is told why: the target is offline");
    expect(help()).toContain("A send still waiting after 60 minutes is reported once");
    expect(help()).toContain("cast send <session_id> --status");
  });

  test("the kept receipt promises no early notice either", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { arrives: "when_online", target_live: false });
    await cli.run("are you there?");
    expect(plain(cli.output)).not.toContain("You'll be told");
    expect(plain(cli.output)).toContain("cast send jx7c6zk --status");
  });
});

describe("a send to a role's earlier session", () => {
  const forwarded = { to_short_id: "jx75cga", sent_to_short_id: "jx7c6zk" };

  test("says where it went and which id it was sent to", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { ...forwarded, arrives: "now" });
    await cli.run("may I read the prod keys?");
    const out = plain(cli.output);
    expect(out).toContain("sent to jx75cga from jx7abcd, arrives now");
    expect(out).toContain("jx7c6zk is an earlier session of this role, so the message went to its current one: write to jx75cga from now on");
  });

  test("says so for a kept one too, and any other send says nothing of it", async () => {
    const kept = command({ CODEX_THREAD_ID: "t" }, { ...forwarded, arrives: "when_online" });
    await kept.run("hello");
    expect(plain(kept.output)).toContain("jx7c6zk is an earlier session of this role");
    const plainSend = command({ CODEX_THREAD_ID: "t" }, { arrives: "now" });
    await plainSend.run("hello");
    expect(plain(plainSend.output)).not.toContain("earlier session");
  });
});

test("a chat line that named or answered a role's earlier session says so once per session", () => {
  const redirected = [{ named: "jx7c6zk", to: "jx75cga" }];
  const relay = { delivered: true, session_short_id: "jx75cga", sent_to_short_id: "jx7c6zk" };
  const note = "jx7c6zk is an earlier session of its role, so the line was taken for its current one: name @jx75cga from now on";
  expect(chatRedirectNotes({ mention_wakes: { sessions: 1, redirected } })).toEqual([note]);
  expect(chatRedirectNotes({ session_relay: relay })).toEqual([note]);
  expect(chatRedirectNotes({ mention_wakes: { redirected }, session_relay: relay })).toEqual([note]);
  expect(chatRedirectNotes({ mention_wakes: { sessions: 1 }, session_relay: { delivered: true, session_short_id: "jx75cga" } })).toEqual([]);
});

test("a kept receipt with no session id to name ends without a command", () => {
  const out: string[] = [];
  printSendResult({ arrives: "when_online", from_short_id: "jx7abcd" }, (t) => out.push(t), { target: "", label: "@reviewer", fromSession: true });
  expect(plain(out)).toContain("A send still waiting after 60 minutes is reported once.");
  expect(plain(out)).not.toContain("cast send");
});

describe("the receipt says when the message arrives", () => {
  const cases: Array<[string, string]> = [
    ["now", "sent to jx7c6zk from jx7abcd, arrives now"],
    ["next_tool_call", "sent to jx7c6zk from jx7abcd, arrives at its next tool call"],
    ["end_of_turn", "sent to jx7c6zk from jx7abcd, arrives when its current turn ends"],
    ["after_prompt", "sent to jx7c6zk from jx7abcd, arrives once someone answers the prompt open in it"],
    ["after_start", "sent to jx7c6zk from jx7abcd, arrives once it finishes starting"],
    ["on_resume", "sent to jx7c6zk from jx7abcd, arrives once its machine resumes it"],
    ["when_online", "kept for jx7c6zk from jx7abcd, arrives when its machine comes back online. A send still waiting after 60 minutes is reported once: cast send jx7c6zk --status shows where it stands."],
    ["held", "kept for jx7c6zk from jx7abcd, arrives only after a person clears its safety stop."],
    ["with_owner", "kept for jx7c6zk from jx7abcd, arrives if its owner sends your suggestion."],
    ["never", "kept for jx7c6zk from jx7abcd, arrives never: a run's log has no agent, so it stays on the run's record."],
  ];
  for (const [arrives, line] of cases) {
    test(arrives, async () => {
      const cli = command({ CODEX_THREAD_ID: "t" }, { arrives, target_live: arrives !== "when_online" });
      await cli.run("update");
      expect(plain(cli.output).slice(2)).toBe(line);
    });
  }

  test("an older server without arrives still reads as sent", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { target_live: true });
    await cli.run("update");
    expect(plain(cli.output)).toBe("✓ sent to jx7c6zk from jx7abcd");
  });
});

describe("--done and --fyi", () => {
  test("--done sends intent done", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await cli.run("--done", "merged; nothing left for you");
    expect(cli.requests[0].body).toMatchObject({ intent: "done", body: "merged; nothing left for you" });
  });

  test.each([["inform", "inform"], ["done", "done"], ["request", undefined]])("--intent %s sends the intent a received message shows", async (word, intent) => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await cli.run("--intent", word, "main is red");
    expect(cli.requests[0].body.intent).toBe(intent);
    expect(cli.requests[0].body.body).toBe("main is red");
  });

  test("--intent beside --fyi or --done is refused before posting", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await expect(cli.run("--intent", "inform", "--done", "x")).rejects.toThrow("pass one of them");
    expect(cli.requests).toEqual([]);
  });

  test("--fyi sends intent inform", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await cli.run("--fyi", "main is red");
    expect(cli.requests[0].body).toMatchObject({ intent: "inform" });
  });

  test("a plain send carries no intent", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await cli.run("question?");
    expect(cli.requests[0].body).not.toHaveProperty("intent");
  });

  test("both flags, or either with --raw, are refused before posting", async () => {
    const both = command({ CODEX_THREAD_ID: "t" });
    await expect(both.run("--done", "--fyi", "x")).rejects.toThrow("Pick one of --done and --fyi");
    const raw = command({ CODEX_THREAD_ID: "t" });
    await expect(raw.run("--raw", "--done", "/model opus")).rejects.toThrow("drop --raw");
    expect([...both.requests, ...raw.requests]).toHaveLength(0);
  });
});

describe("--status", () => {
  test("posts the status query from the current session", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { sends: [] });
    await cli.run("--status");
    expect(cli.requests).toEqual([{ path: "/cli/messages/status", body: { to: "jx7c6zk", from: "t" } }]);
    expect(plain(cli.output)).toBe("No sends from this session to jx7c6zk.");
  });

  test("refuses message text and send flags", async () => {
    const cases: Array<[string[], string]> = [
      [["--status", "hello"], "--status takes no message text"],
      [["--status", "--done"], "--status shows past sends; it does not take --done"],
      [["--status", "--wake"], "it does not take --wake"],
    ];
    for (const [args, message] of cases) {
      const cli = command({ CODEX_THREAD_ID: "t" });
      await expect(cli.run(...args)).rejects.toThrow(message);
      expect(cli.requests).toHaveLength(0);
    }
  });

  test("--json prints the rows as the server sent them, uncoloured", async () => {
    const sends = [
      { created_at: 1_000, status: "delivered", typed_in_at: 2_000, delivered_at: 3_000, intent: "request", preview: "can you take auth?" },
      { created_at: 4_000, status: "undeliverable", reason: "terminal waiting for a human answer", intent: "inform", preview: "fyi" },
    ];
    const cli = command({ CODEX_THREAD_ID: "t" }, { sends });
    await cli.run("--status", "--json");
    expect(cli.requests).toEqual([{ path: "/cli/messages/status", body: { to: "jx7c6zk", from: "t" } }]);
    expect(cli.output).toHaveLength(1);
    expect(JSON.parse(cli.output[0])).toEqual({ to_short_id: "jx7c6zk", sends });
  });

  test("--json with no sends is an empty list, not a sentence", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { sends: [] });
    await cli.run("--status", "--json");
    expect(JSON.parse(cli.output.join("\n"))).toEqual({ to_short_id: "jx7c6zk", sends: [] });
  });

  test("--json without --status is refused before anything is sent", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" });
    await expect(cli.run("--json", "hello")).rejects.toThrow("--json goes with --status");
    expect(cli.requests).toHaveLength(0);
  });

  test("one line per send: state, times, intent, preview", () => {
    const now = 1_000_000_000;
    const out: string[] = [];
    printSendStatus({
      to_short_id: "jx7c6zk",
      sends: [
        { created_at: now - 30_000, status: "pending", intent: "done", preview: "nothing left for you" },
        { created_at: now - 600_000, status: "delivered", typed_in_at: now - 590_000, delivered_at: now - 530_000, intent: "request", preview: "can you take auth?" },
        { created_at: now - 7_200_000, status: "cancelled", intent: "inform", preview: "fyi" },
        { created_at: now - 60_000, status: "injected", intent: "request", preview: "claimed, not pasted" },
        { created_at: now - 60_000, status: "injected", typed_in_at: now - 50_000, intent: "request", preview: "pasted" },
        { created_at: now - 60_000, status: "held", intent: "request", preview: "until a person clears it" },
        { created_at: now - 60_000, status: "undeliverable", reason: "terminal waiting for a human answer", intent: "request", preview: "x" },
      ],
    }, (t) => out.push(t), now);
    expect(plain(out).split("\n")).toEqual([
      "Your last 7 sends to jx7c6zk, newest first:",
      "  waiting       sent 30s ago [done]  nothing left for you",
      "  delivered     sent 10m ago, typed in 9m ago, delivered 8m ago  can you take auth?",
      "  cancelled     sent 2h ago [fyi]  fyi",
      "  sending       sent 1m ago  claimed, not pasted",
      "  typed in      sent 1m ago, typed in 50s ago  pasted",
      "  held          sent 1m ago  until a person clears it",
      "  undeliverable sent 1m ago (terminal waiting for a human answer)  x",
    ]);
  });
});

describe("a refused send", () => {
  test("keeps the body and prints the one command that sends it", async () => {
    const held: Array<{ target: string; body: string }> = [];
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Not sent. jx7c6zk was killed. Sending would restart it."); },
      print: () => {},
      hold: (target, body) => { held.push({ target, body }); return "/tmp/held/jx7c6zk-1.txt"; },
    });
    const body = "a long\nmulti-line brief";
    await expect(program.parseAsync(["send", "jx7c6zk", body], { from: "user" }))
      .rejects.toThrow("cast send --wake jx7c6zk - < /tmp/held/jx7c6zk-1.txt");
    expect(held).toEqual([{ target: "jx7c6zk", body }]);
  });

  test("other failures pass through and keep nothing", async () => {
    let kept = false;
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Session not found"); },
      print: () => {},
      hold: () => { kept = true; return ""; },
    });
    await expect(program.parseAsync(["send", "jx7c6zk", "hi"], { from: "user" })).rejects.toThrow(/^Session not found$/);
    expect(kept).toBe(false);
  });
});

describe("a refused send", () => {
  test("keeps the body and prints the one command that sends it", async () => {
    const held: Array<{ target: string; body: string }> = [];
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Not sent. jx7c6zk was killed. Sending would restart it."); },
      print: () => {},
      hold: (target, body) => { held.push({ target, body }); return "/tmp/held/jx7c6zk-1.txt"; },
    });
    const body = "a long\nmulti-line brief";
    await expect(program.parseAsync(["send", "jx7c6zk", body], { from: "user" }))
      .rejects.toThrow("cast send --wake jx7c6zk - < /tmp/held/jx7c6zk-1.txt");
    expect(held).toEqual([{ target: "jx7c6zk", body }]);
  });

  test("other failures pass through and keep nothing", async () => {
    let kept = false;
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Session not found"); },
      print: () => {},
      hold: () => { kept = true; return ""; },
    });
    await expect(program.parseAsync(["send", "jx7c6zk", "hi"], { from: "user" })).rejects.toThrow(/^Session not found$/);
    expect(kept).toBe(false);
  });
});

describe("a refused send", () => {
  test("keeps the body and prints the one command that sends it", async () => {
    const held: Array<{ target: string; body: string }> = [];
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Not sent. jx7c6zk was killed. Sending would restart it."); },
      print: () => {},
      hold: (target, body) => { held.push({ target, body }); return "/tmp/held/jx7c6zk-1.txt"; },
    });
    const body = "a long\nmulti-line brief";
    await expect(program.parseAsync(["send", "jx7c6zk", body], { from: "user" }))
      .rejects.toThrow("cast send --wake jx7c6zk - < /tmp/held/jx7c6zk-1.txt");
    expect(held).toEqual([{ target: "jx7c6zk", body }]);
  });

  test("other failures pass through and keep nothing", async () => {
    let kept = false;
    const program = new Command();
    registerSessionSendCommand(program, {
      currentSession: () => "jx7abcd",
      post: async () => { throw new Error("Session not found"); },
      print: () => {},
      hold: () => { kept = true; return ""; },
    });
    await expect(program.parseAsync(["send", "jx7c6zk", "hi"], { from: "user" })).rejects.toThrow(/^Session not found$/);
    expect(kept).toBe(false);
  });
});

describe("--cancel", () => {
  test("cancels every undelivered send from this session, one line each", async () => {
    const sends = [
      { ref: "aaa111", outcome: "cancelled", preview: "stop the deploy" },
      { ref: "bbb222", outcome: "being_delivered", preview: "start the deploy" },
      { ref: "ccc333", outcome: "delivered", preview: "hello" },
    ];
    const cli = command({ CODEX_THREAD_ID: "t" }, { sends });
    await cli.run("--cancel");
    expect(cli.requests).toEqual([{ path: "/cli/messages/cancel", body: { to: "jx7c6zk", from: "t" } }]);
    expect(plain(cli.output).split("\n")).toEqual([
      "  cancelled       aaa111  stop the deploy",
      "  being delivered bbb222  start the deploy",
      "  delivered       ccc333  hello",
    ]);
  });

  test("a ref cancels just that send", async () => {
    const cli = command({ CODEX_THREAD_ID: "t" }, { sends: [] });
    await cli.run("--cancel", "aaa111");
    expect(cli.requests).toEqual([{ path: "/cli/messages/cancel", body: { to: "jx7c6zk", from: "t", ref: "aaa111" } }]);
    expect(plain(cli.output)).toBe("No undelivered sends from this session to jx7c6zk.");
  });

  test("refuses message text, other flags and an unknown sender", async () => {
    const cases: Array<[string[], string]> = [
      [["hello", "--cancel"], "--cancel takes no message text"],
      [["--cancel", "--status"], "it does not take --status"],
      [["--cancel", "--wake"], "it does not take --wake"],
    ];
    for (const [args, message] of cases) {
      const cli = command({ CODEX_THREAD_ID: "t" });
      await expect(cli.run(...args)).rejects.toThrow(message);
      expect(cli.requests).toHaveLength(0);
    }
    await expect(command().run("--cancel")).rejects.toThrow("Sender session not detected");
  });

  test("--status names each send's ref", () => {
    const out: string[] = [];
    printSendStatus({ to_short_id: "jx7c6zk", sends: [{ ref: "aaa111", created_at: 0, status: "pending", intent: "request", preview: "x" }] }, (t) => out.push(t), 30_000);
    expect(plain(out).split("\n")[1]).toBe("  waiting       sent 30s ago  aaa111  x");
  });
});
