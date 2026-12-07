import { describe, test, expect, mock } from "bun:test";
import { parseSessionLine, parseLine, parseCodexLine, extractMessages, parseSessionFile, parseCodexSessionFile, extractTeamInfo, extractSummaryTitle, extractParentUuid, detectCliFlags, claudeBannerText, type ClaudeSessionEntry } from "./parser.js";
import { headlessRunStaysOutOfInbox } from "./headlessRuns.js";
import { extractCodexForkRoot, extractCodexSessionMetadata, isCompletedStandaloneCodexReview, isCompletedNativeCodexReviewChild } from "./codexSessionMeta.js";
import { classifyApiErrorBanner } from "@codecast/shared/contracts";

describe("Parser malformed JSON handling", () => {
  test("parseSessionLine logs warning and returns null for malformed JSON", () => {
    const consoleWarnSpy = mock(() => {});
    const originalWarn = console.warn;
    console.warn = consoleWarnSpy;

    const result = parseSessionLine('this is not valid json');

    expect(result).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();
    const calls = consoleWarnSpy.mock.calls as unknown[][];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[0][0]).toContain('[parser] Failed to parse session line');
    expect(calls[1][0]).toContain('[parser] Line content:');

    console.warn = originalWarn;
  });

  test("parseSessionLine handles valid JSON correctly", () => {
    const validJson = '{"type":"user","message":{"role":"user","content":"test"},"timestamp":"2025-12-24T00:00:00.000Z"}';
    const result = parseSessionLine(validJson);

    expect(result).not.toBeNull();
    expect(result?.type).toBe("user");
  });

  test("parseSessionLine returns null for empty lines without logging", () => {
    const consoleWarnSpy = mock(() => {});
    const originalWarn = console.warn;
    console.warn = consoleWarnSpy;

    const result = parseSessionLine('   ');

    expect(result).toBeNull();
    expect(consoleWarnSpy).not.toHaveBeenCalled();

    console.warn = originalWarn;
  });

  test("parseLine logs warning for malformed JSON", () => {
    const consoleWarnSpy = mock(() => {});
    const originalWarn = console.warn;
    console.warn = consoleWarnSpy;

    const result = parseLine('invalid json {{{');

    expect(result).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();

    console.warn = originalWarn;
  });

  test("parseCodexLine logs warning for malformed JSON", () => {
    const consoleWarnSpy = mock(() => {});
    const originalWarn = console.warn;
    console.warn = consoleWarnSpy;

    const result = parseCodexLine('not valid json');

    expect(result).toBeNull();
    expect(consoleWarnSpy).toHaveBeenCalled();

    console.warn = originalWarn;
  });

  test("parseSessionLine truncates long malformed lines in warning", () => {
    const consoleWarnSpy = mock(() => {});
    const originalWarn = console.warn;
    console.warn = consoleWarnSpy;

    const longLine = 'x'.repeat(200);
    parseSessionLine(longLine);

    expect(consoleWarnSpy).toHaveBeenCalled();
    const calls = consoleWarnSpy.mock.calls as unknown[][];
    const contentWarning = calls[1][0] as string;
    expect(contentWarning.length).toBeLessThan(longLine.length + 50);
    expect(contentWarning).toContain('...');

    console.warn = originalWarn;
  });
});

describe("parser - codex images", () => {
  test("extracts user inline image blocks and strips codex image tags from text", () => {
    const jsonl = JSON.stringify({
      timestamp: "2026-02-25T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "<image name=[Image #1]>\n</image>\nPlease inspect this" },
          { type: "input_image", image_url: "data:image/png;base64,QUJDRA==" },
        ],
      },
    });

    const messages = parseCodexSessionFile(jsonl);

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toBe("Please inspect this");
    expect(messages[0].images).toHaveLength(1);
    expect(messages[0].images?.[0]).toEqual({
      mediaType: "image/png",
      data: "QUJDRA==",
    });
  });

  test("extracts tool output images and associates them to tool call ids", () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-02-25T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "browser-tools.screenshot",
          call_id: "call_1",
          arguments: "{\"fullPage\":true}",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: [
            { type: "output_text", text: "captured image" },
            { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" },
          ],
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done." }],
        },
      }),
    ];

    const messages = parseCodexSessionFile(lines.join("\n"));

    expect(messages).toHaveLength(3);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].toolCalls).toHaveLength(1);
    expect(messages[0].toolCalls?.[0].id).toBe("call_1");
    expect(messages[1].role).toBe("assistant");
    expect(messages[1].toolResults).toHaveLength(1);
    expect(messages[1].toolResults?.[0]).toEqual({
      toolUseId: "call_1",
      content: "captured image",
    });
    expect(messages[1].images).toHaveLength(1);
    expect(messages[1].images?.[0]).toEqual({
      mediaType: "image/jpeg",
      data: "AAAA",
      toolUseId: "call_1",
    });
    expect(messages[2].role).toBe("assistant");
    expect(messages[2].content).toBe("Done.");
  });

  test("preserves raw function_call arguments for apply_patch", () => {
    const rawPatch = "*** Begin Patch\n*** Update File: src/test.ts\n@@\n-foo\n+bar\n*** End Patch";
    const lines = [
      JSON.stringify({
        timestamp: "2026-02-25T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "apply_patch",
          call_id: "call_patch_1",
          arguments: rawPatch,
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_patch_1",
          output: "{\"output\":\"Success\"}",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Done." }],
        },
      }),
    ];

    const messages = parseCodexSessionFile(lines.join("\n"));
    expect(messages).toHaveLength(3);
    expect(messages[0].toolCalls).toHaveLength(1);
    expect(messages[0].toolCalls?.[0]).toEqual({
      id: "call_patch_1",
      name: "apply_patch",
      input: { input: rawPatch },
    });
  });

  test("preserves codex assistant/tool interleaving instead of flattening one whole turn", () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-02-25T00:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "I’m checking the docs first." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call_docs",
          arguments: "{\"cmd\":\"rg README.md\"}",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_docs",
          output: "README.md",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:04.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "The main overview is in README.md." }],
        },
      }),
    ];

    const messages = parseCodexSessionFile(lines.join("\n"));

    expect(messages).toHaveLength(4);
    expect(messages.map((msg) => msg.role)).toEqual(["assistant", "assistant", "assistant", "assistant"]);
    expect(messages[0].content).toBe("I’m checking the docs first.");
    expect(messages[1].toolCalls?.[0].name).toBe("exec_command");
    expect(messages[2].toolResults?.[0]).toEqual({
      toolUseId: "call_docs",
      content: "README.md",
    });
    expect(messages[3].content).toBe("The main overview is in README.md.");
  });

  test("assigns stable UUIDs from codex response item ids and call ids", () => {
    const lines = [
      JSON.stringify({
        timestamp: "2026-02-25T00:00:00.000Z",
        type: "response_item",
        payload: {
          id: "user_1",
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Run tests" }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:01.000Z",
        type: "response_item",
        payload: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "I’ll run them." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          call_id: "call_1",
          arguments: "{\"cmd\":\"bun test\"}",
        },
      }),
      JSON.stringify({
        timestamp: "2026-02-25T00:00:03.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: "ok",
        },
      }),
    ];

    const first = parseCodexSessionFile(lines.join("\n"));
    const second = parseCodexSessionFile(lines.join("\n"));

    expect(first.map((m) => m.uuid)).toEqual([
      "codex-message-user_1",
      "codex-message-msg_1",
      "codex-function-call-call_1",
      "codex-function-output-call_1",
    ]);
    expect(second.map((m) => m.uuid)).toEqual(first.map((m) => m.uuid));
  });

  test("synthesizes stable UUIDs for codex items without ids", () => {
    const jsonl = JSON.stringify({
      timestamp: "2026-02-25T00:00:00.000Z",
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "No explicit id" }],
      },
    });

    const first = parseCodexSessionFile(jsonl);
    const second = parseCodexSessionFile(jsonl);
    const withEarlierLine = parseCodexSessionFile([
      JSON.stringify({
        timestamp: "2026-02-24T23:59:59.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Earlier item" }],
        },
      }),
      jsonl,
    ].join("\n"));

    expect(first).toHaveLength(1);
    expect(first[0].uuid).toMatch(/^codex-message-/);
    expect(second[0].uuid).toBe(first[0].uuid);
    expect(withEarlierLine[1].uuid).toBe(first[0].uuid);
  });
});

describe("extractCodexForkRoot - collapsing resume/fork chains", () => {
  const meta = (id: string, forkedFrom?: string) =>
    JSON.stringify({
      timestamp: "2026-06-21T18:53:54.890Z",
      type: "session_meta",
      payload: {
        id,
        ...(forkedFrom ? { forked_from_id: forkedFrom } : {}),
        cwd: "/Users/dev/src/codecast",
        originator: "Codex Desktop",
        source: "vscode",
      },
    });

  test("resolves a multi-hop fork chain to its original root", () => {
    // Codex stacks ancestry newest-first; the file's own session_meta is line 1.
    const head = [
      meta("c", "b"),
      meta("b", "a"),
      meta("a"), // root: forked from nothing
    ].join("\n");
    expect(extractCodexForkRoot(head)).toBe("a");
  });

  test("every fork in a chain resolves to the SAME root (no duplicates)", () => {
    const root = meta("a");
    const child = [meta("b", "a"), root].join("\n");
    const grandchild = [meta("c", "b"), meta("b", "a"), root].join("\n");
    // Sibling forked from the same parent as the grandchild's parent.
    const sibling = [meta("d", "b"), meta("b", "a"), root].join("\n");
    expect(extractCodexForkRoot(child)).toBe("a");
    expect(extractCodexForkRoot(grandchild)).toBe("a");
    expect(extractCodexForkRoot(sibling)).toBe("a");
  });

  test("returns the file's own id when there is no fork lineage", () => {
    expect(extractCodexForkRoot(meta("solo"))).toBe("solo");
  });

  test("stops at the deepest ancestor embedded in a truncated head", () => {
    // Head only reaches back to b (its parent record isn't present).
    const head = [meta("c", "b"), meta("b", "a")].join("\n");
    expect(extractCodexForkRoot(head)).toBe("a");
    // If even b's record is missing, we can only see c's immediate parent b.
    const shallower = meta("c", "b");
    expect(extractCodexForkRoot(shallower)).toBe("b");
  });

  test("ignores non-session_meta lines and is undefined when none present", () => {
    const withBody = [
      meta("c", "b"),
      meta("b", "a"),
      meta("a"),
      JSON.stringify({ type: "event_msg", payload: { type: "token_count" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message" } }),
    ].join("\n");
    expect(extractCodexForkRoot(withBody)).toBe("a");
    expect(extractCodexForkRoot("")).toBeUndefined();
    expect(extractCodexForkRoot('{"type":"response_item"}')).toBeUndefined();
  });

  test("survives a corrupt forked_from cycle without hanging", () => {
    const head = [meta("a", "b"), meta("b", "a")].join("\n");
    // Cycle guard: returns deterministically rather than looping forever.
    const root = extractCodexForkRoot(head);
    expect(root === "a" || root === "b").toBe(true);
  });

  // Codex 0.167 writes a spawned thread with forked_from_id AND parent_thread_id set to
  // its spawner, then the spawner's own session_meta below it. Keying it on the spawner
  // merged both transcripts into one row that ended up parented to itself (hidden from
  // the team feed as a subagent).
  test("a spawned subagent or reviewer is its own root, not its parent's resume", () => {
    const spawned = (id: string, parentId: string, source: unknown) =>
      JSON.stringify({
        type: "session_meta",
        payload: { id, forked_from_id: parentId, parent_thread_id: parentId, source },
      });
    const threadSpawn = { subagent: { thread_spawn: { parent_thread_id: "main", depth: 1 } } };
    expect(extractCodexForkRoot([spawned("child", "main", threadSpawn), meta("main")].join("\n"))).toBe("child");
    expect(extractCodexForkRoot([spawned("rev", "main", { subagent: "review" }), meta("main")].join("\n"))).toBe("rev");
    // A resume of the spawned child still collapses onto the child.
    expect(extractCodexForkRoot([meta("child2", "child"), spawned("child", "main", threadSpawn), meta("main")].join("\n"))).toBe("child");
  });
});

describe("Codex review lifecycle metadata", () => {
  test("extracts the native review child's parent thread", () => {
    const head = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "review-child",
        parent_thread_id: "review-wrapper",
        originator: "codex_exec",
        source: { subagent: "review" },
      },
    });
    expect(extractCodexSessionMetadata(head)).toEqual({
      id: "review-child",
      parentThreadId: "review-wrapper",
      originator: "codex_exec",
      source: { subagent: "review" },
    });
  });

  test("retires only a terminal standalone codex review wrapper", () => {
    const metadata = {
      id: "review-wrapper",
      originator: "codex_exec",
      source: "exec" as const,
    };
    const terminal = [
      JSON.stringify({ type: "event_msg", payload: { type: "exited_review_mode" } }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
    ].join("\n");

    expect(isCompletedStandaloneCodexReview(metadata, terminal)).toBe(true);
    expect(isCompletedStandaloneCodexReview(metadata, terminal.replace("task_complete", "agent_message"))).toBe(false);
    expect(isCompletedStandaloneCodexReview({ ...metadata, source: "cli" }, terminal)).toBe(false);
    expect(isCompletedStandaloneCodexReview({ ...metadata, originator: "codecast" }, terminal)).toBe(false);
  });

  test("recognizes a terminal native review child", () => {
    const metadata = {
      id: "review-child",
      parentThreadId: "review-wrapper",
      originator: "codex_exec",
      source: { subagent: "review" },
    };
    const terminal = JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } });

    expect(isCompletedNativeCodexReviewChild(metadata, terminal)).toBe(true);
    expect(isCompletedNativeCodexReviewChild(metadata, terminal.replace("task_complete", "agent_message"))).toBe(false);
    expect(isCompletedNativeCodexReviewChild({ ...metadata, source: { subagent: "worker" } }, terminal)).toBe(false);
  });
});

describe("parser - thinking content extraction", () => {
  test("extracts thinking content from assistant message", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "test-uuid-1",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Let me analyze this problem step by step.",
            },
            {
              type: "text",
              text: "Here's my response.",
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].thinking).toBe("Let me analyze this problem step by step.");
    expect(messages[0].content).toBe("Here's my response.");
  });

  test("handles multiple thinking blocks", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "test-uuid-2",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "First thought. ",
            },
            {
              type: "thinking",
              thinking: "Second thought.",
            },
            {
              type: "text",
              text: "Final answer.",
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].thinking).toBe("First thought. Second thought.");
    expect(messages[0].content).toBe("Final answer.");
  });

  test("handles thinking without text content", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "test-uuid-3",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Just thinking, no response yet.",
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].thinking).toBe("Just thinking, no response yet.");
    expect(messages[0].content).toBe("");
  });

  test("handles text without thinking", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "test-uuid-4",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Direct response without thinking.",
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].thinking).toBeUndefined();
    expect(messages[0].content).toBe("Direct response without thinking.");
  });

  test("handles thinking with tool calls", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "test-uuid-5",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "I need to use a tool for this.",
            },
            {
              type: "text",
              text: "Let me check that for you.",
            },
            {
              type: "tool_use",
              id: "tool-1",
              name: "read_file",
              input: { path: "/test/file.txt" },
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].thinking).toBe("I need to use a tool for this.");
    expect(messages[0].content).toBe("Let me check that for you.");
    expect(messages[0].toolCalls).toHaveLength(1);
    expect(messages[0].toolCalls?.[0].name).toBe("read_file");
  });

  test("parses JSONL with thinking blocks", () => {
    const jsonl = JSON.stringify({
      type: "assistant",
      uuid: "test-uuid-6",
      timestamp: "2024-01-01T00:00:00Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "Analyzing the request.",
          },
          {
            type: "text",
            text: "Here's what I found.",
          },
        ],
      },
    });

    const messages = parseSessionFile(jsonl);

    expect(messages).toHaveLength(1);
    expect(messages[0].thinking).toBe("Analyzing the request.");
    expect(messages[0].content).toBe("Here's what I found.");
  });

  test("handles string content (no thinking)", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "user",
        uuid: "test-uuid-7",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "user",
          content: "Simple string message",
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    expect(messages[0].content).toBe("Simple string message");
    expect(messages[0].thinking).toBeUndefined();
  });

  test("preserves message uuid", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "preserved-uuid",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "Some thinking.",
            },
            {
              type: "text",
              text: "Some text.",
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].uuid).toBe("preserved-uuid");
  });

  test("handles empty thinking string", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "test-uuid-8",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking: "",
            },
            {
              type: "text",
              text: "Response text.",
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].thinking).toBeUndefined();
    expect(messages[0].content).toBe("Response text.");
  });

  test("real-world example with mixed content", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "real-world-uuid",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [
            {
              type: "thinking",
              thinking:
                "The user is asking about file parsing. I should check the current implementation first before suggesting changes.",
            },
            {
              type: "text",
              text: "Let me examine the parser to understand the current implementation.",
            },
            {
              type: "tool_use",
              id: "toolu_01ABC123",
              name: "Read",
              input: {
                file_path: "/src/parser.ts",
              },
            },
          ],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("assistant");
    expect(messages[0].thinking).toContain("should check the current implementation");
    expect(messages[0].content).toContain("examine the parser");
    expect(messages[0].toolCalls).toHaveLength(1);
    expect(messages[0].toolCalls?.[0].name).toBe("Read");
  });

  test("keeps a slash command's isMeta expansion (the command's .md body)", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "user",
        uuid: "cmd-invocation",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "user",
          content:
            "<command-message>learn</command-message>\n<command-name>/learn</command-name>\n<command-args>just testing</command-args>",
        },
      },
      {
        type: "user",
        uuid: "cmd-expansion",
        isMeta: true,
        timestamp: "2024-01-01T00:00:01Z",
        message: {
          role: "user",
          content: [{ type: "text", text: "# /learn\n\nPurpose: Deeply analyze a codebase." }],
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(2);
    expect(messages[0].content).toContain("<command-name>/learn</command-name>");
    expect(messages[1].content).toContain("Purpose: Deeply analyze a codebase.");
  });

  test("still skips an isMeta message that does not follow a command invocation", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2024-01-01T00:00:00Z",
        message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
      },
      {
        type: "user",
        uuid: "stray-meta",
        isMeta: true,
        timestamp: "2024-01-01T00:00:01Z",
        message: { role: "user", content: [{ type: "text", text: "internal meta noise" }] },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe("hi");
  });

  test("skips the [Codecast import] truncation notice even without isMeta (older imports)", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "user",
        uuid: "import-notice",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "user",
          content:
            "[Codecast import] This Claude session was truncated to avoid overly-long context (which can break Claude Code /compact).\nOriginal: 434 messages. Included: last 393 messages + first user message.",
        },
      },
      {
        type: "user",
        uuid: "real-first",
        timestamp: "2024-01-01T00:00:01Z",
        message: { role: "user", content: "fix the auth bug" },
      },
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2024-01-01T00:00:02Z",
        message: { role: "assistant", content: [{ type: "text", text: "on it" }] },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe("fix the auth bug");
    expect(messages[1].content).toBe("on it");
  });
});

describe("per-message model extraction", () => {
  test("carries the model from an assistant entry", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "m1",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Generated reply." }],
          model: "claude-opus-4-8",
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].model).toBe("claude-opus-4-8");
  });

  test("drops the <synthetic> marker used by system-generated banners", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "m2",
        timestamp: "2024-01-01T00:00:00Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "API Error: Request timed out." }],
          model: "<synthetic>",
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].model).toBeUndefined();
  });

  test("leaves model unset on user entries and old string-format messages", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "user",
        uuid: "m3",
        timestamp: "2024-01-01T00:00:00Z",
        message: { role: "user", content: [{ type: "text", text: "hello" }] },
      },
      {
        type: "human",
        uuid: "m4",
        timestamp: "2024-01-01T00:00:01Z",
        message: "old format text",
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(2);
    expect(messages[0].model).toBeUndefined();
    expect(messages[1].model).toBeUndefined();
  });
});

describe("API-error banner rewrite (burst throttle vs quota park)", () => {
  const banner = (extra: Record<string, unknown>) => ({
    type: "assistant" as const,
    uuid: "b1",
    timestamp: "2026-09-04T19:14:41.028Z",
    message: {
      role: "assistant" as const,
      model: "<synthetic>",
      content: [{ type: "text" as const, text: "You've reached your Fable limit. Run /usage-credits to continue or switch models with /model." }],
    },
    isApiErrorMessage: true,
    ...extra,
  });
  const transient = `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account's rate limit. Please try again later."},"request_id":"req_011Ceiw6MEu34wgEmTDQ8e2Y"}`;

  test("a transient 429 is synced as the marked throttle banner", () => {
    const [msg] = extractMessages([banner({ apiErrorStatus: 429, errorDetails: transient })]);
    expect(msg.content.startsWith("Rate limited ·")).toBe(true);
    expect(msg.content).toContain("Claude Code showed: You've reached your Fable limit.");
    expect(msg.model).toBeUndefined();
  });

  test("a quota park keeps the CLI's own words", () => {
    // A real weekly exhaustion writes the same line with no transient body.
    const [plain] = extractMessages([banner({ apiErrorStatus: 429 })]);
    expect(plain.content).toBe("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.");
    const [quota] = extractMessages([banner({ apiErrorStatus: 429, errorDetails: `429 {"type":"error","error":{"type":"exceeded_limit"}}` })]);
    expect(quota.content).toBe("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.");
  });

  test("a 429 Claude Code marks model_requires_usage_credits is a quota park, not a burst", () => {
    // Real 2.1.281 entry (2026-09-24): transient wording in errorDetails, but
    // the CLI's own apiError says the Fable window is spent. Rewritten as a
    // throttle, the session retried on the spent account and never switched.
    const [msg] = extractMessages([banner({ apiErrorStatus: 429, errorDetails: transient, apiError: "model_requires_usage_credits" })]);
    expect(msg.content).toBe("You've reached your Fable limit. Run /usage-credits to continue or switch models with /model.");
    expect(classifyApiErrorBanner(msg.content)).toBe("limit");
  });

  test("claudeBannerText leaves ordinary assistant text alone", () => {
    expect(claudeBannerText({}, "hello")).toBe("hello");
    expect(claudeBannerText({ isApiErrorMessage: true, apiErrorStatus: 429, errorDetails: transient }, "x").startsWith("Rate limited ·")).toBe(true);
  });

  test("the short /model-switch form keeps the CLI's own words despite a transient-looking 429", () => {
    // A spent Fable window renders "You've reached your Fable limit. /model
    // to switch models." with the same rate_limit_error payload as a burst
    // (real JSONL 2026-09-15/18) — the words alone decide, so no rewrite.
    const short = "You've reached your Fable limit. /model to switch models.";
    const [msg] = extractMessages([banner({ apiErrorStatus: 429, errorDetails: transient })]);
    expect(msg.content.startsWith("Rate limited ·")).toBe(true); // long-form control still rewrites
    const [kept] = extractMessages([{
      type: "assistant" as const,
      uuid: "b2",
      timestamp: "2026-09-18T19:02:43.993Z",
      message: { role: "assistant" as const, model: "<synthetic>", content: [{ type: "text" as const, text: short }] },
      isApiErrorMessage: true,
      apiErrorStatus: 429,
      errorDetails: transient,
    }]);
    expect(kept.content).toBe(short);
  });
});

describe("queued-command attachments (Ctrl+Enter / busy-agent delivery)", () => {
  // A turn the agent receives while busy is written as type:"attachment" with
  // attachment.type:"queued_command" — the text lives in attachment.prompt, NOT in
  // message.content. These used to be dropped, silently losing real user messages.
  test("emits a queued human prompt as a user message", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "assistant",
        uuid: "a1",
        timestamp: "2026-06-18T20:15:00Z",
        message: { role: "assistant", content: [{ type: "text", text: "working on it" }] },
      },
      {
        type: "attachment",
        uuid: "queued-1",
        timestamp: "2026-06-18T20:15:48Z",
        attachment: {
          type: "queued_command",
          prompt: "After you are done: run two workflows over the tasks.",
          commandMode: "prompt",
          origin: { kind: "human" },
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({
      uuid: "queued-1",
      role: "user",
      content: "After you are done: run two workflows over the tasks.",
    });
  });

  // The attachment's own timestamp is the ENQUEUE time; the agent receives the
  // turn later, and the harness writes the line then. Synced with the early
  // stamp it sorted before turns already on the server and every "newer than
  // my latest" delta reader skipped it — a mid-turn task notification became a
  // background watch the web never saw close (2026-08-17).
  test("stamps a queued turn with its delivery time (the matching dequeue), not its enqueue time", () => {
    const notice = "<task-notification>\n<task-id>bm01pn6rk</task-id>\n<status>completed</status>\n</task-notification>";
    const entries: ClaudeSessionEntry[] = [
      { type: "assistant", uuid: "a1", timestamp: "2026-08-17T17:35:03Z", message: { role: "assistant", content: [{ type: "text", text: "still working" }] } },
      { type: "queue-operation", operation: "enqueue", timestamp: "2026-08-17T17:35:04.083Z", content: notice },
      { type: "queue-operation", operation: "remove", timestamp: "2026-08-17T17:35:10.393Z", content: notice },
      { type: "attachment", uuid: "queued-n", timestamp: "2026-08-17T17:35:04.083Z", attachment: { type: "queued_command", prompt: notice, commandMode: "task-notification" } },
    ];
    const messages = extractMessages(entries);
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ uuid: "queued-n", role: "user", content: notice });
    expect(messages[1].timestamp).toBe(Date.parse("2026-08-17T17:35:10.393Z"));
  });

  test("without a matching dequeue a queued turn is never stamped earlier than the turn already emitted", () => {
    const entries: ClaudeSessionEntry[] = [
      { type: "assistant", uuid: "a1", timestamp: "2026-08-17T17:35:09Z", message: { role: "assistant", content: [{ type: "text", text: "still working" }] } },
      { type: "attachment", uuid: "queued-p", timestamp: "2026-08-17T17:35:04Z", attachment: { type: "queued_command", prompt: "next, do X", commandMode: "prompt", origin: { kind: "human" } } },
    ];
    const messages = extractMessages(entries);
    expect(messages[1].timestamp).toBe(Date.parse("2026-08-17T17:35:09Z"));
  });

  test("a queued turn newer than everything before it keeps its own stamp", () => {
    const entries: ClaudeSessionEntry[] = [
      { type: "assistant", uuid: "a1", timestamp: "2026-08-17T17:35:03Z", message: { role: "assistant", content: [{ type: "text", text: "done" }] } },
      { type: "attachment", uuid: "queued-q", timestamp: "2026-08-17T17:36:00Z", attachment: { type: "queued_command", prompt: "thanks", commandMode: "prompt" } },
    ];
    expect(extractMessages(entries)[1].timestamp).toBe(Date.parse("2026-08-17T17:36:00Z"));
  });

  test("strips leading terminal control bytes from the queued prompt", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "attachment",
        uuid: "queued-2",
        timestamp: "2026-06-18T20:15:05Z",
        // \x01\x0b are bracketed-paste markers captured with the keystrokes.
        attachment: { type: "queued_command", prompt: "\x01\x0b<session-message from=\"jx75ema\"> hi" },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe("<session-message from=\"jx75ema\"> hi");
  });

  test("skips an empty queued prompt and non-queued attachment types", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "attachment",
        uuid: "queued-empty",
        timestamp: "2026-06-18T20:15:05Z",
        attachment: { type: "queued_command", prompt: "   " },
      },
      {
        type: "attachment",
        uuid: "hook",
        timestamp: "2026-06-18T20:15:06Z",
        attachment: { type: "hook_cancelled" },
      },
    ];

    expect(extractMessages(entries)).toHaveLength(0);
  });

  // A queued turn that also carries an image stores attachment.prompt as a
  // content-block ARRAY, not a string. The string-only handler called
  // prompt.replace(...) on the array, threw, and wedged the WHOLE transcript's
  // file sync at that byte offset forever (no further messages ever synced).
  test("emits a multimodal queued prompt (array) with its text and image", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "attachment",
        uuid: "queued-img",
        timestamp: "2026-06-18T20:15:48Z",
        attachment: {
          type: "queued_command",
          prompt: [
            { type: "text", text: "[Image #1] literally right now its fine and not injecting WHY?" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORabc==" } },
          ],
          commandMode: "prompt",
          origin: { kind: "human" },
        },
      },
    ];

    const messages = extractMessages(entries);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      uuid: "queued-img",
      role: "user",
      content: "[Image #1] literally right now its fine and not injecting WHY?",
    });
    expect(messages[0].images).toEqual([{ mediaType: "image/png", data: "iVBORabc==" }]);
  });

  // Belt-and-suspenders: any unexpected non-string, non-array prompt must not throw
  // (a throw here wedges the entire transcript, as the image case did in prod).
  test("does not throw on an unexpected prompt shape", () => {
    const entries: ClaudeSessionEntry[] = [
      {
        type: "attachment",
        uuid: "queued-weird",
        timestamp: "2026-06-18T20:15:05Z",
        // Deliberately malformed to exercise the defensive coercion.
        attachment: { type: "queued_command", prompt: 42 as unknown as string },
      },
    ];

    expect(() => extractMessages(entries)).not.toThrow();
    expect(extractMessages(entries)).toHaveLength(0);
  });
});

describe("extractTeamInfo - agent-team teammate stamps", () => {
  // Shapes verified against real teammate transcripts (Claude Code 2.1.201):
  // every message line of a TEAMMATE session carries teamName + agentName;
  // lead transcripts and setup lines (agent-setting/mode) carry neither.
  test("finds team stamps past unstamped setup lines", () => {
    const content = [
      JSON.stringify({ type: "agent-setting", agentSetting: "Explore", sessionId: "c57f0264" }),
      JSON.stringify({ type: "mode", mode: "normal", sessionId: "c57f0264" }),
      JSON.stringify({ type: "user", uuid: "u1", teamName: "session-aafd7be1", agentName: "web-audit", message: { role: "user", content: "hi" } }),
    ].join("\n");
    expect(extractTeamInfo(content)).toEqual({ teamName: "session-aafd7be1", agentName: "web-audit" });
  });

  test("returns undefined for a lead/plain transcript (no stamps)", () => {
    const content = [
      JSON.stringify({ type: "user", uuid: "u1", message: { role: "user", content: "hi" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", message: { role: "assistant", content: "yo" } }),
    ].join("\n");
    expect(extractTeamInfo(content)).toBeUndefined();
  });

  test("requires BOTH stamps on one line and skips malformed lines", () => {
    const content = [
      "not json at all",
      JSON.stringify({ type: "user", uuid: "u1", teamName: "session-x", message: { role: "user", content: "half-stamped" } }),
      JSON.stringify({ type: "assistant", uuid: "a1", teamName: "session-x", agentName: "convex-audit" }),
    ].join("\n");
    expect(extractTeamInfo(content)).toEqual({ teamName: "session-x", agentName: "convex-audit" });
  });
});

describe("parser - multi-block tool results", () => {
  test("keeps one line per step for a browser_batch result and lifts its screenshot", () => {
    const line = JSON.stringify({
      type: "user",
      uuid: "u1",
      timestamp: "2026-08-17T17:21:26.620Z",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_batch",
          content: [
            { type: "text", text: "[computer:left_click] Clicked at (660, 178)" },
            { type: "text", text: "[computer:wait] Waited for 3 seconds" },
            { type: "text", text: "[computer:screenshot] Successfully captured screenshot (1568x762, jpeg) - ID: ss_1" },
            { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "/9j/AAAA" } },
            { type: "text", text: "\n\nTab Context:\n- Executed on tabId: 1" },
          ],
        }],
      },
    });
    const [msg] = parseSessionFile(line);
    expect(msg.toolResults?.[0].content).toBe(
      "[computer:left_click] Clicked at (660, 178)\n[computer:wait] Waited for 3 seconds\n[computer:screenshot] Successfully captured screenshot (1568x762, jpeg) - ID: ss_1\n\nTab Context:\n- Executed on tabId: 1",
    );
    expect(msg.images?.[0]).toMatchObject({ mediaType: "image/jpeg", toolUseId: "toolu_batch" });
  });
});

describe("parser - harness text riding a tool_result row", () => {
  const carrierRow = (text: string, resultText: string) => JSON.stringify({
    type: "user",
    uuid: "u-carrier",
    timestamp: "2026-09-07T15:36:46.786Z",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: resultText }] },
        { type: "text", text },
      ],
    },
  });

  test("folds the ToolSearch postscript into the result instead of emitting a user prompt", () => {
    const [msg] = parseSessionFile(carrierRow("Tool loaded.", "schemas…"));
    expect(msg.role).toBe("user");
    expect(msg.content).toBe("");
    expect(msg.toolResults).toEqual([{ toolUseId: "toolu_1", content: "schemas…\n\nTool loaded.", isError: undefined }]);
  });

  test("keeps the fork directive with the Agent result it followed", () => {
    const directive = "<fork-boilerplate>\nYou are a worker fork.\n</fork-boilerplate>\n\nYour directive: say ok.";
    const [msg] = parseSessionFile(carrierRow(directive, "Fork started — processing in background"));
    expect(msg.content).toBe("");
    expect(msg.toolResults?.[0].content).toBe(`Fork started — processing in background\n\n${directive}`);
  });

  test("a ToolSearch result names the tools it loaded", () => {
    const [msg] = parseSessionFile(JSON.stringify({
      type: "user", uuid: "u-search", timestamp: "2026-11-05T12:42:00.000Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_s", content: [
        { type: "tool_reference", tool_name: "Monitor" },
        { type: "tool_reference", tool_name: "WebFetch" },
      ] }] },
      toolUseResult: { matches: ["Monitor", "WebFetch"], query: "select:Monitor,WebFetch", total_deferred_tools: 58 },
    }));
    expect(msg.toolResults?.[0].content).toBe("Loaded tool: Monitor\nLoaded tool: WebFetch");
  });

  test("a typed prompt in its own row is untouched", () => {
    const [msg] = parseSessionFile(JSON.stringify({
      type: "user", uuid: "u-typed", timestamp: "2026-09-07T15:36:46.786Z",
      message: { role: "user", content: [{ type: "text", text: "Tool loaded." }] },
    }));
    expect(msg.content).toBe("Tool loaded.");
    expect(msg.toolResults).toBeUndefined();
  });
});

describe("per-message usage extraction (org-roles-standing.md T4)", () => {
  const line = (message: any, extra: Record<string, any> = {}) => JSON.stringify({
    type: "assistant", uuid: "u1", timestamp: "2026-09-12T10:00:00.000Z",
    message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "text", text: "hello" }], ...message },
    ...extra,
  });

  test("an assistant record's usage rides the parsed message", () => {
    const [msg] = parseSessionFile(line({ usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 } }));
    expect(msg.usage).toEqual({ input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 });
  });

  test("a synthetic banner or a record without usage carries none", () => {
    const [noUsage] = parseSessionFile(line({}));
    expect(noUsage.usage).toBeUndefined();
    const [synthetic] = parseSessionFile(line({ model: "<synthetic>", usage: { input_tokens: 1, output_tokens: 1 } }));
    expect(synthetic.usage).toBeUndefined();
    const [malformed] = parseSessionFile(line({ usage: { input_tokens: "12" } }));
    expect(malformed.usage).toBeUndefined();
  });
});

describe("parser - Claude Code auto-continue limit wait", () => {
  // Real system entry from 2026-09-30 (CC 2.1.286): the only JSONL record of
  // that limit park.
  test("syncs as a limit banner, other informational lines stay system", () => {
    const entries = [
      { type: "system", subtype: "informational", uuid: "u1", timestamp: "2026-09-30T19:44:04.449Z", content: "Usage limit reached · continuing automatically at 6:10pm · esc to cancel" },
      { type: "system", subtype: "informational", uuid: "u2", timestamp: "2026-09-30T19:48:07.837Z", content: "Automatic continue cancelled · /rate-limit-options to re-arm" },
    ] as unknown as ClaudeSessionEntry[];
    const [park, cancelled] = extractMessages(entries);
    expect(park.role).toBe("assistant");
    expect(park.uuid).toBe("u1");
    expect(classifyApiErrorBanner(park.content)).toBe("limit");
    expect(cancelled.role).toBe("system");
    expect(cancelled.content).toBe("Automatic continue cancelled · /rate-limit-options to re-arm");
  });
});

describe("extractSummaryTitle - the agent's own session name", () => {
  const line = (o: object) => JSON.stringify(o);
  const user = line({ type: "user", message: { role: "user", content: 'mentions "type":"ai-title" in text' } });

  test("reads the latest ai-title", () => {
    const content = [user, line({ type: "ai-title", aiTitle: "First guess", sessionId: "s" }), user, line({ type: "ai-title", aiTitle: "Better guess", sessionId: "s" })].join("\n");
    expect(extractSummaryTitle(content)).toBe("Better guess");
  });

  test("a /rename beats the ai-title", () => {
    const content = [line({ type: "custom-title", customTitle: "Mine", sessionId: "s" }), line({ type: "ai-title", aiTitle: "Guess", sessionId: "s" })].join("\n");
    expect(extractSummaryTitle(content)).toBe("Mine");
  });

  test("falls back to the legacy summary entry", () => {
    expect(extractSummaryTitle([user, line({ type: "summary", summary: "Old style" })].join("\n"))).toBe("Old style");
    expect(extractSummaryTitle(user)).toBeUndefined();
  });
});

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

  test("a self-referencing chain ends", () => {
    const cyclic = [
      line({ type: "attachment", uuid: "a", parentUuid: "b" }),
      line({ type: "attachment", uuid: "b", parentUuid: "a" }),
      line({ type: "user", uuid: "u4", parentUuid: "a", message: { role: "user", content: "x" } }),
    ].join("\n");
    expect(["a", "b"]).toContain(extractParentUuid(cyclic)!);
  });
});
