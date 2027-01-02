import { describe, expect, test } from "bun:test";
import { formatSessionMessage, stampDeliveryId } from "@codecast/shared/contracts";
import { DRAIN_MAX_CYCLES, awaitTmuxComposerPayload, drainTmuxComposer, tmuxComposerHoldsPayload, tmuxComposerText, tmuxWatchablePrefix } from "./daemon.js";

// ct-40212 / ct-47277: a painted composer does not prove stdin is being read,
// and a foreign probe character typed to prove it can outrace any screen-based
// drain check (a probe still pty-buffered is invisible to capture-pane, renders
// after the drain verifies clean, and submits glued to the message —
// "q<message>"). The Enter gate replaces the probe: after the paste, Enter is
// withheld until the composer visibly holds the payload with nothing before
// it. The pty guarantees byte order, so a visible payload proves every earlier
// byte was consumed too.
//
// These tests drive the gate with a scripted `exec`: a fake pane whose
// composer and pty-buffer behavior is deterministic per test.

type Args = string[];
const BOX = (composer: string) => `
 ▐▛███▜▌   Claude Code v2.1.228
▝▜█████▛▘  Fable 5

────────────────────────────────────────
❯ ${composer}
────────────────────────────────────────
  ⏵⏵ bypass permissions on
`;

const PAYLOAD = "Hello world, this is the injected message body";

describe("tmuxWatchablePrefix", () => {
  test("strips whitespace and caps at 40 chars", () => {
    expect(tmuxWatchablePrefix("a b\nc")).toBe("abc");
    expect(tmuxWatchablePrefix("x".repeat(100))).toBe("x".repeat(40));
  });

  test("blank payloads and payloads containing prompt glyphs are unwatchable", () => {
    expect(tmuxWatchablePrefix(" ")).toBeNull();
    expect(tmuxWatchablePrefix("quote: ❯ something")).toBeNull();
    expect(tmuxWatchablePrefix("quote: › something")).toBeNull();
  });
});

describe("awaitTmuxComposerPayload", () => {
  test("a typed report tail retains its embedded divider", async () => {
    const tail = `last result\n${"─".repeat(40)}\ncheck: prompt fidelity\n</task-comment>`;
    const payload = `Earlier report lines\n${tail}`;
    const screen = BOX(tail.replaceAll("\n", "\n  "));
    expect(tmuxComposerText(screen)).toContain("check: prompt fidelity");
    expect(await awaitTmuxComposerPayload("t:0.0", payload, {
      typed: true,
      budgetMs: 1000,
      exec: async () => ({ stdout: screen, stderr: "" }),
      rePaste: async () => { throw new Error("must not duplicate the report"); },
    })).toBe("matched");
  });

  test.each([false, true])("Codex collapsed paste excludes its footer before faint text is removed (styled=%s)", async styled => {
    const footer = styled
      ? "  \x1b[38;2;246;226;183mgpt-6-astra xhigh\x1b[2m · \x1b[0m\x1b[38;2;171;223;167m~/src/codecast\x1b[2m · \x1b[0mFix Jordan switch state"
      : "  gpt-6-astra xhigh · ~/src/codecast · Fix Jordan switch state";
    expect(await awaitTmuxComposerPayload("t:0.0", PAYLOAD.repeat(25), {
      bracketedPaste: true, allowRePaste: false,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: `› [Pasted Content ${PAYLOAD.repeat(25).length} chars]\n \n${footer}\n` }) as any,
    })).toBe("matched");
  });

  // Codex 0.169 with startup warnings: the row under the model line stays while the prompt holds text.
  test.each([
    `${" ".repeat(190)}\x1b[38;5;179m⚠ 4 warnings\x1b[39m · \x1b[1mf2\x1b[0m to view`,
    `${" ".repeat(190)}⚠ 1 warning · f2 to view`,
    "  ← for agents · ? for shortcuts",
  ])("Codex collapsed paste excludes the hint row under its footer: %s", async hints => {
    const screen = (draft: string) => async () => ({ stdout: `› ${draft}\n\n  gpt-6-astra medium · ~/src/codecast · Continue\n${hints}\n` }) as any;
    const opts = { bracketedPaste: true, allowRePaste: false, budgetMs: 1000, rePaste: async () => { throw new Error("must not repeat the paste"); } };
    const chip = `[Pasted Content ${PAYLOAD.repeat(25).length} chars]`;
    expect(await awaitTmuxComposerPayload("t:0.0", PAYLOAD.repeat(25), { ...opts, exec: screen(chip) })).toBe("matched");
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD.repeat(25), { ...opts, exec: screen(`${chip}\nforeign`) })).rejects.toThrow("INJECT_UNVERIFIED");
  });

  test.each(["foreign", "\nforeign", "[Pasted Content 100 chars]"])("Codex footer recognition does not hide extra draft text: %s", async residue => {
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD.repeat(25), {
      bracketedPaste: true, allowRePaste: false, budgetMs: 1000,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: `› [Pasted Content ${PAYLOAD.repeat(25).length} chars]\n${residue}\n\n  gpt-6-astra xhigh · ~/src/codecast\n` }) as any,
    })).rejects.toThrow("INJECT_UNVERIFIED");
  });

  test("a long single-line bracketed paste can collapse into a chip", async () => {
    expect(await awaitTmuxComposerPayload("t:0.0", PAYLOAD.repeat(25), {
      bracketedPaste: true,
      allowRePaste: false,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: BOX("[Pasted text #98]") }) as any,
    })).toBe("matched");
  });

  test.each(["[Pasted text #98] foreign", "[Pasted text #98]\nforeign", "[Pasted text #98]\n[Pasted text #99]"])("a paste chip with residue is refused: %s", async composer => {
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD.repeat(25), {
      bracketedPaste: true,
      allowRePaste: false,
      budgetMs: 1_000,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: BOX(composer) }) as any,
    })).rejects.toThrow("INJECT_UNVERIFIED");
  });

  // ct-51354: a collapsed chip hides its own text, so the "+N lines" it prints
  // is the only thing on screen that says WHOSE paste it is. Reading any single
  // chip as our payload submitted the human's own unsent paste as our message —
  // and acked a delivery the agent never saw. The count is the discriminator:
  // Claude Code prints one break per newline, so a four-line payload reads
  // "+3 lines" and a stranger's twenty-line draft reads "+20 lines".
  const FOUR_LINES = "first line\nsecond line\nthird line\nfourth line";

  test("a chip whose line count matches the payload is ours", async () => {
    expect(await awaitTmuxComposerPayload("t:0.0", FOUR_LINES, {
      bracketedPaste: true,
      allowRePaste: false,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: BOX("[Pasted text #1 +3 lines]") }) as any,
    })).toBe("matched");
  });

  test("a chip claiming a different line count is a stranger's draft, never submitted", async () => {
    await expect(awaitTmuxComposerPayload("t:0.0", FOUR_LINES, {
      bracketedPaste: true,
      allowRePaste: false,
      budgetMs: 1_000,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: BOX("[Pasted text #1 +20 lines]") }) as any,
    })).rejects.toThrow("INJECT_UNVERIFIED");
  });

  test("a counted chip over a single-line payload is a stranger's draft", async () => {
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      bracketedPaste: true,
      allowRePaste: false,
      budgetMs: 1_000,
      rePaste: async () => { throw new Error("must not repeat the paste"); },
      exec: async () => ({ stdout: BOX("[Pasted text #1 +10 lines]") }) as any,
    })).rejects.toThrow("INJECT_UNVERIFIED");
  });

  test("matches when the composer shows the payload, without any keys sent", async () => {
    const sends: string[] = [];
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(PAYLOAD) };
      if (args[0] === "send-keys") sends.push(args[args.length - 1]);
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      rePaste: async () => { throw new Error("must not re-paste on a clean match"); },
      exec: exec as any,
    });
    expect(out).toBe("matched");
    expect(sends.length).toBe(0); // the gate observes; only the caller sends Enter
  });

  test("residue before the payload triggers drain + re-paste, then matches (the q leak, ct-47277)", async () => {
    // A late-flushing probe-era char (or stale draft byte) sits glued to the
    // front of the rendered payload. Before the gate, the blind Enter
    // submitted "q<message>". The gate must refuse, clear, re-paste, and only
    // match the clean composer.
    let composer = `q${PAYLOAD}`;
    const sends: string[] = [];
    let rePastes = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(composer) };
      if (args[0] === "send-keys") {
        const key = args[args.length - 1];
        sends.push(key);
        if (key === "C-k") composer = "";
      }
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      rePaste: async () => { rePastes++; composer = PAYLOAD; },
      exec: exec as any,
    });
    expect(out).toBe("matched");
    expect(rePastes).toBe(1);
    // The clearing bytes must precede the re-paste in the pty stream.
    expect(sends.filter((k) => k === "C-k").length).toBeGreaterThan(0);
  });

  test("frozen pane (deaf boot) waits for the buffered paste to flush — never re-pastes", async () => {
    // The pane is byte-identical to the pre-paste capture: the paste is still
    // pty-buffered. A re-paste here would double the message once the buffer
    // drains. The gate must wait, then match when the flush renders.
    const prePaste = BOX("");
    let polls = 0;
    let rePastes = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") {
        polls++;
        return { stdout: polls <= 5 ? prePaste : BOX(PAYLOAD) };
      }
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      prePaste,
      rePaste: async () => { rePastes++; },
      exec: exec as any,
    });
    expect(out).toBe("matched");
    expect(rePastes).toBe(0);
  });

  test("a repainting empty prompt times out without another paste", async () => {
    const prePaste = BOX("");
    const sends: string[] = [];
    let rePastes = 0;
    let polls = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: `${prePaste} ${++polls}` };
      if (args[0] === "send-keys") sends.push(args[args.length - 1]);
      return { stdout: "" };
    };
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      prePaste,
      rePaste: async () => { rePastes++; },
      budgetMs: 900,
      exec: exec as any,
    })).rejects.toThrow("AGENT_STDIN_NOT_READY");
    expect(rePastes).toBe(0);
    expect(sends).toEqual([]);
  });

  test("two copies at the prompt are refused, cleared and re-pasted (ct-49753)", async () => {
    // claude holding the composer in history-recall mode does not act on the
    // clearing keys, so a re-paste landed on top of a first copy the gate had
    // already read as foreign and the message was recorded twice. Two copies on
    // screen is the doubling signature: refuse, clear (the composer shows text,
    // so the keys land), re-paste, and match only the single copy.
    let composer = `${PAYLOAD}${PAYLOAD}`;
    const sends: string[] = [];
    let rePastes = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(composer) };
      if (args[0] === "send-keys") {
        const key = args[args.length - 1];
        sends.push(key);
        if (key === "C-k") composer = "";
      }
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      rePaste: async () => { rePastes++; composer = PAYLOAD; },
      exec: exec as any,
    });
    expect(out).toBe("matched");
    expect(rePastes).toBe(1);
    expect(sends.filter((k) => k === "C-k").length).toBeGreaterThan(0);
  });

  test("a doubled paste chip is refused too", async () => {
    // A multi-line payload collapses to a chip, so the second copy shows up as
    // a second chip rather than as repeated text.
    let composer = "[Pasted text #1 +3 lines][Pasted text #2 +3 lines]";
    let rePastes = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(composer) };
      if (args[0] === "send-keys" && args[args.length - 1] === "C-k") composer = "";
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", "one\ntwo\n\nthree", {
      bracketedPaste: true,
      rePaste: async () => { rePastes++; composer = "[Pasted text #1 +3 lines]"; },
      exec: exec as any,
    });
    expect(out).toBe("matched");
    expect(rePastes).toBe(1); // the doubled chip never matched
  });

  test("a payload that repeats its own opening still matches", async () => {
    // The count works by looking for the watched prefix a second time, which a
    // self-repeating payload satisfies on its own. Such a payload opts out and
    // keeps the plain prefix match rather than failing every delivery.
    const repeating = `${"z".repeat(60)}${"z".repeat(60)}`;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(repeating) };
      if (args[0] === "send-keys") throw new Error("must not type over a clean composer");
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", repeating, {
      rePaste: async () => { throw new Error("must not re-paste"); },
      exec: exec as any,
    });
    expect(out).toBe("matched");
  });

  // A client that stalls between two reads leaves the first characters of the
  // message alone at the prompt, for longer than a foreign draft is given.
  test.each([true, false])("the message's own first characters are waited on, not read as foreign (re-paste allowed=%s)", async allowRePaste => {
    let captures = 0;
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      typed: true,
      allowRePaste,
      rePaste: async () => { throw new Error("must not write the message again"); },
      exec: (async (args: Args) => {
        if (args[0] === "send-keys") throw new Error("must not clear a message still arriving");
        return { stdout: BOX(++captures <= 6 ? "Hello w" : PAYLOAD) };
      }) as any,
    });
    expect(out).toBe("matched");
    expect(captures).toBe(7);
  });

  test("a message that keeps growing is waited on past the stall limit", async () => {
    const started = Date.now();
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      typed: true,
      allowRePaste: false,
      rePaste: async () => {},
      // One more character every 400 ms: 4 s in all, never 3 s without growth.
      exec: (async () => {
        const grown = 1 + Math.floor((Date.now() - started) / 400);
        return { stdout: BOX(grown > 10 ? PAYLOAD : PAYLOAD.slice(0, grown)) };
      }) as any,
    });
    expect(out).toBe("matched");
    expect(Date.now() - started).toBeGreaterThan(3_500);
  }, 20_000);

  test("a message whose rest was lost is cleared and pasted again", async () => {
    let composer = "Hello w";
    let rePastes = 0;
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      rePaste: async () => {
        expect(composer).toBe("");
        rePastes++;
        composer = PAYLOAD;
      },
      exec: (async (args: Args) => {
        if (args[0] === "send-keys" && args[args.length - 1] === "C-k") composer = "";
        return { stdout: args[0] === "capture-pane" ? BOX(composer) : "" };
      }) as any,
    });
    expect(out).toBe("matched");
    expect(rePastes).toBe(1);
  }, 20_000);

  test("a message whose rest was lost is uncertain where a second paste is not allowed", async () => {
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      allowRePaste: false,
      rePaste: async () => {},
      exec: (async () => ({ stdout: BOX("Hello w") })) as any,
    })).rejects.toThrow(/has not appeared intact/);
  }, 20_000);

  test("a prompt line holding only frame glyphs is not the start of the message", async () => {
    const started = Date.now();
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      allowRePaste: false,
      rePaste: async () => {},
      exec: (async () => ({ stdout: BOX("│") })) as any,
    })).rejects.toThrow(/has not appeared intact/);
    expect(Date.now() - started).toBeLessThan(2_500);
  }, 20_000);

  test("a draft that only shares the message's first letters is still foreign", async () => {
    await expect(awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      typed: true,
      allowRePaste: false,
      rePaste: async () => {},
      exec: (async () => ({ stdout: BOX("Hello there") })) as any,
    })).rejects.toThrow(/has not appeared intact/);
  });

  test("throws AGENT_STDIN_NOT_READY when the payload never renders", async () => {
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX("stuck foreign draft") };
      return { stdout: "" };
    };
    await expect(
      awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
        rePaste: async () => {},
        budgetMs: 1_500,
        exec: exec as any,
      }),
    ).rejects.toThrow(/AGENT_STDIN_NOT_READY/);
  });

  test("glyphless pane is unwatchable — nothing typed, legacy timing applies", async () => {
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "send-keys") throw new Error("must not type into a glyphless pane");
      return { stdout: "opencode ready\nno prompt glyph here\n" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      rePaste: async () => { throw new Error("must not re-paste"); },
      exec: exec as any,
    });
    expect(out).toBe("unwatchable");
  });

  test("payload containing a prompt glyph is unwatchable before any capture", async () => {
    // A quoted "❯" inside the message would break the last-glyph anchor and
    // loop the gate forever — bail to the legacy path instead.
    const exec = async (): Promise<{ stdout: string }> => {
      throw new Error("must not touch tmux at all");
    };
    const out = await awaitTmuxComposerPayload("t:0.0", "the prompt shows ❯ here", {
      rePaste: async () => {},
      exec: exec as any,
    });
    expect(out).toBe("unwatchable");
  });

  // A 14-line payload is the one whose chip reads "+13 lines": Claude Code
  // counts the breaks between lines, not the lines.
  const THIRTEEN_BREAKS = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`).join("\n");

  test("multi-line paste rendered as a collapsed chip counts as the payload", async () => {
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX("[Pasted text #1 +13 lines]") };
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", THIRTEEN_BREAKS, {
      bracketedPaste: true,
      rePaste: async () => { throw new Error("must not re-paste on a clean chip"); },
      exec: exec as any,
    });
    expect(out).toBe("matched");
  });

  test("residue before the chip fails the match and clears", async () => {
    let composer = "q[Pasted text #1 +13 lines]";
    let rePastes = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(composer) };
      if (args[0] === "send-keys" && args[args.length - 1] === "C-k") composer = "";
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", THIRTEEN_BREAKS, {
      bracketedPaste: true,
      rePaste: async () => { rePastes++; composer = "[Pasted text #1 +13 lines]"; },
      exec: exec as any,
    });
    expect(out).toBe("matched");
    expect(rePastes).toBe(1);
  });

  test("a soft-wrapped payload still matches (whitespace-insensitive prefix)", async () => {
    // The TUI wraps the box at arbitrary points, inserting newlines and
    // padding the continuation line — sometimes mid-word.
    const wrapped = `Hello world, this is the injec\n  ted message body`;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: BOX(wrapped) };
      return { stdout: "" };
    };
    const out = await awaitTmuxComposerPayload("t:0.0", PAYLOAD, {
      rePaste: async () => { throw new Error("must not re-paste"); },
      exec: exec as any,
    });
    expect(out).toBe("matched");
  });
});

// ---------------------------------------------------------------------------
// Per-client composer shapes (the D0 matrix's CI half, ct-49536)
//
// The real-client matrix in messaging.e2e.test.ts needs the binaries installed,
// so it skips on every CI runner. These frames were captured from live panes of
// each client (2026-09-06) with the same multi-line payload pasted and not yet
// submitted, so the gate's per-client behaviour is pinned everywhere — a
// renamed paste chip or a lost prompt glyph fails here without a binary.
// ---------------------------------------------------------------------------

const MULTILINE = "matrix payload first line\nsecond line\n\nfourth after a blank line";

const CLAUDE_PASTED = `
 ▐▛███▛█   Claude Code v2.1.263
▝▜██████▀  Fable 5.1 with high effort · API Usage Billing
  ▝▝ ▝▝    /private/tmp/matrix-claude
                                                       ● high · /effort
────────────────────────────────────────────────────────────────────────
❯ [Pasted text #1 +3 lines]
────────────────────────────────────────────────────────────────────────
  paste again to expand
`;

const CODEX_PASTED = `
╭─────────────────────────────────────────╮
│ >_ OpenAI Codex (v0.153.4)              │
│                                         │
│ model:       matrix   /model to change  │
│ directory:   /private/tmp/matrix-codex  │
│ permissions: YOLO mode                  │
╰─────────────────────────────────────────╯
› matrix payload first line
  second line
  fourth after a blank line
  matrix default · /private/tmp/matrix-codex
`;

const GROK_PASTED = `
  /private/tmp/matrix-grok                                    1.5K / 200K
                          ╭──────────────────────────────────────────────╮
                          │matrix payload first line                     │
                          │second line                                   │
                          │                                              │
                          │fourth after a blank line                     │
                          ╰─ paste again or double-click to expand ──────╯
  ╭────────────────────────────────────────────────────────────────────╮
  │ ❯ [Pasted: 4 lines]                                                │
  ╰──────────────────────────────── matrix · always-approve ───────────╯
  Enter:send  │  Shift+Tab:mode  │  Ctrl+x:shortcuts
`;

const OPENCODE_PASTED = `
                    ┃
                    ┃  [Pasted ~4 lines]
                    ┃
                    ┃  Build · matrix-model matrix
                    ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀
                                   tab agents  ctrl+p commands
  /private/tmp/matrix-opencode                          1.18.29
`;

describe("awaitTmuxComposerPayload — real client composers", () => {
  const gate = async (pane: string, payload: string): Promise<string> => {
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "capture-pane") return { stdout: pane };
      if (args[0] === "send-keys") throw new Error(`must not type into a settled composer: ${args.join(" ")}`);
      return { stdout: "" };
    };
    return awaitTmuxComposerPayload("t:0.0", payload, {
      bracketedPaste: payload.includes("\n"),
      rePaste: async () => { throw new Error("must not re-paste a composer that holds the payload"); },
      budgetMs: 2_000,
      exec: exec as any,
    });
  };

  test("claude collapses the paste to a chip and the gate accepts it", async () => {
    expect(await gate(CLAUDE_PASTED, MULTILINE)).toBe("matched");
  });

  test("codex renders the lines at its › prompt (the blank line is not drawn)", async () => {
    // The composer drops the empty line; the gate compares whitespace-free, so
    // the prefix still matches what was pasted.
    expect(await gate(CODEX_PASTED, MULTILINE)).toBe("matched");
  });

  test("grok's own chip wording is accepted too", async () => {
    // "[Pasted: 4 lines]" — a different string from claude's, matched by shape.
    expect(await gate(GROK_PASTED, MULTILINE)).toBe("matched");
  });

  test("opencode has no prompt glyph, so the gate hands back to legacy timing", async () => {
    // Nothing is typed and nothing is re-pasted: the post-submit verifier is
    // the safety net for glyphless clients.
    expect(await gate(OPENCODE_PASTED, MULTILINE)).toBe("unwatchable");
  });
});

// ct-49614: the same test, asked BEFORE the paste rather than after it. A retry
// whose earlier attempt pasted but failed to submit must submit what is at the
// prompt, never paste a second copy — nine stacked copies of one message reached
// a resumed codex composer this way, all of which would have submitted together.
//
// It is literally the gate's own test (the gate calls this function), which is
// what ct-49841 fixed: the two used to be separate code, the gate counting
// copies and this one matching a bare prefix, so the composer the gate refused
// as doubled was the same composer this one waved through to Enter.
describe("tmuxComposerHoldsPayload", () => {
  const withFooter = (draft: string) => `${BOX(draft)}  dev\n  shift+tab to cycle`;

  test.each(["hi", "on", "dev"])("%s in the footer is not a duplicate draft", (payload) => {
    expect(tmuxComposerHoldsPayload(withFooter(payload), payload)).toBe(true);
    expect(tmuxComposerHoldsPayload(withFooter(""), payload)).toBe(false);
    expect(tmuxComposerHoldsPayload(withFooter(`${payload} ${payload}`), payload)).toBe(false);
    expect(tmuxComposerHoldsPayload(withFooter(`${payload}\n\n  ${payload}`), payload)).toBe(false);
  });

  test("a framed multiline composer ends before the keyboard hints", () => {
    const pane = "│ ❯ hi │\n│ there │\n╰─────────────────╯\nhi there to continue";
    expect(tmuxComposerHoldsPayload(pane, "hi there")).toBe(true);
  });

  test("the Enter gate accepts hi without clearing or re-pasting", async () => {
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      expect(args[0]).toBe("capture-pane");
      return { stdout: withFooter("hi") };
    };
    expect(await awaitTmuxComposerPayload("t:0.0", "hi", {
      rePaste: async () => { throw new Error("must not re-paste hi"); },
      exec: exec as any,
      budgetMs: 2_000,
    })).toBe("matched");
  });

  test("the payload at the prompt is recognized across the soft-wrapped lines", () => {
    expect(tmuxComposerHoldsPayload(CODEX_PASTED, MULTILINE)).toBe(true);
    expect(tmuxComposerHoldsPayload(BOX(PAYLOAD), PAYLOAD)).toBe(true);
  });

  test("an empty composer or a foreign draft is not the payload", () => {
    expect(tmuxComposerHoldsPayload(BOX(""), PAYLOAD)).toBe(false);
    expect(tmuxComposerHoldsPayload(BOX("something the human typed"), PAYLOAD)).toBe(false);
  });

  test("two copies at the prompt are not 'already there' (ct-49841)", () => {
    // The doubled composer ct-49753 refuses at the gate. Read as "already at
    // the prompt" it took the pre-paste short circuit straight to Enter, which
    // submits both copies as one message: the very outcome the gate's count
    // exists to prevent.
    expect(tmuxComposerHoldsPayload(BOX(`${PAYLOAD}${PAYLOAD}`), PAYLOAD)).toBe(false);
    expect(tmuxComposerHoldsPayload(BOX(`${PAYLOAD} ${PAYLOAD}`), PAYLOAD)).toBe(false);
  });

  test("a payload that repeats its own opening is still recognized once", () => {
    // Same opt-out the gate makes: such a payload reads as two copies of
    // itself, so counting would reject every delivery of it.
    const repeating = "z".repeat(120);
    expect(tmuxComposerHoldsPayload(BOX(repeating), repeating)).toBe(true);
  });

  test("the same text as transcript above the prompt does not count", () => {
    // A redelivery of a message the agent already took: the text is on screen,
    // but it is history, and the composer below it is empty. Submitting there
    // would send a blank line and ack a message that was never re-sent.
    expect(tmuxComposerHoldsPayload(`❯ ${PAYLOAD}\n───────\n❯ \n`, PAYLOAD)).toBe(false);
  });

  test("a collapsed paste chip is NOT accepted", () => {
    // The chip carries no text, so it could be anyone's draft — the Enter gate
    // may trust it a beat after its own paste, but a retry that has pasted
    // nothing yet cannot. Falling through to the drain and paste is the safe
    // answer here, not submitting a stranger's message under our id.
    expect(tmuxComposerHoldsPayload(CLAUDE_PASTED, MULTILINE)).toBe(false);
    expect(tmuxComposerHoldsPayload(GROK_PASTED, MULTILINE)).toBe(false);
  });

  describe("a framed send, whose first 40 characters end before its delivery id", () => {
    const framed = (body: string, id: string) => stampDeliveryId(formatSessionMessage("sender-a", body), id);
    const first = framed("first: stop the build", "delivery-1");
    const second = framed("second: start the deploy", "delivery-2");
    const atPrompt = (...drafts: string[]) => BOX(drafts.join("\n").replaceAll("\n", "\n  "));

    test("another delivery from the same sender is not this payload", () => {
      expect(tmuxWatchablePrefix(first)).toBe(tmuxWatchablePrefix(second));
      expect(tmuxComposerHoldsPayload(atPrompt(first), first)).toBe(true);
      expect(tmuxComposerHoldsPayload(atPrompt(first), second)).toBe(false);
    });

    test("an id that only starts with this one is another delivery", () => {
      expect(tmuxComposerHoldsPayload(atPrompt(framed("first", "delivery-10")), first)).toBe(false);
    });

    test("two deliveries stacked at the prompt are neither one", () => {
      for (const payload of [first, second]) {
        expect(tmuxComposerHoldsPayload(atPrompt(first, second), payload)).toBe(false);
        expect(tmuxComposerHoldsPayload(atPrompt(second, first), payload)).toBe(false);
        expect(tmuxComposerHoldsPayload(atPrompt(payload, payload), payload)).toBe(false);
      }
    });

    test("the Enter gate does not match over another delivery", async () => {
      await expect(awaitTmuxComposerPayload("t:0.0", second, {
        rePaste: async () => {},
        allowRePaste: false,
        exec: async () => ({ stdout: atPrompt(first), stderr: "" }),
        budgetMs: 2_000,
      })).rejects.toThrow("the original paste has not appeared intact");
    });
  });

  test("a glyphless pane and an unwatchable payload answer no", () => {
    expect(tmuxComposerHoldsPayload(OPENCODE_PASTED, MULTILINE)).toBe(false);
    expect(tmuxComposerHoldsPayload(BOX("anything"), " ")).toBe(false);
  });
});

describe("drainTmuxComposer", () => {
  const CYCLE = ["C-a", "C-k", "BSpace"];
  // Pane whose composer shows `draft` (multi-line drafts render as
  // continuation lines under the glyph, then the box rule).
  const paneWith = (draft: string) =>
    `⏺ done\n${"─".repeat(20)}\n❯ ${draft.split("\n").join("\n  ")}\n${"─".repeat(20)}\n  ⏵⏵ bypass permissions on`;
  const fakeExec = (captures: string[]) => {
    const sends: string[] = [];
    let captureCount = 0;
    const exec = async (args: Args): Promise<{ stdout: string }> => {
      if (args[0] === "send-keys") sends.push(args[args.length - 1]);
      if (args[0] === "capture-pane") return { stdout: captures[Math.min(captureCount++, captures.length - 1)] };
      return { stdout: "" };
    };
    return { exec, sends, captured: () => captureCount };
  };

  test("three cycles of C-a/C-k/BSpace, then stops once the prompt reads empty", async () => {
    const f = fakeExec([paneWith("")]);
    await drainTmuxComposer("t:0.0", f.exec as any);
    expect(f.sends).toEqual([...CYCLE, ...CYCLE, ...CYCLE]);
    expect(f.captured()).toBe(1);
  });

  test("keeps cycling while a multi-line draft is still visible", async () => {
    // A 7-line <session-message> draft: the first two checks still show text.
    const f = fakeExec([paneWith("<session-message>\nline\nline\nline"), paneWith("<session-message>"), paneWith("")]);
    await drainTmuxComposer("t:0.0", f.exec as any);
    expect(f.sends.length).toBe(9 * CYCLE.length);
    expect(f.sends.filter(k => k === "BSpace").length).toBe(9);
    expect(f.captured()).toBe(3);
  });

  test("gives up after DRAIN_MAX_CYCLES when the prompt never empties", async () => {
    const f = fakeExec([paneWith("stuck")]);
    await drainTmuxComposer("t:0.0", f.exec as any);
    expect(f.sends.length).toBe(DRAIN_MAX_CYCLES * CYCLE.length);
  });

  test("a glyphless pane ends the drain after the first check", async () => {
    const f = fakeExec(["no prompt here"]);
    await drainTmuxComposer("t:0.0", f.exec as any);
    expect(f.sends.length).toBe(3 * CYCLE.length);
  });

  // ct-49610: on a pane that has painted its composer but is not reading stdin
  // the clearing keys are recorded as message text — claude 2.1.263 draws them
  // as nothing, so the Enter gate reads a clean composer and submits
  // "\v\x01\v\x01\v<payload>". An empty composer has nothing to clear, so
  // `onlyWhenDrafted` withholds the keys there.
  test("onlyWhenDrafted: an empty composer gets no clearing keys", async () => {
    const f = fakeExec([paneWith("")]);
    expect(await drainTmuxComposer("t:0.0", f.exec as any, { onlyWhenDrafted: true })).toBe(false);
    expect(f.sends).toEqual([]);
  });

  test("onlyWhenDrafted: a draft at the prompt is still drained", async () => {
    const f = fakeExec([paneWith("half-typed thought"), paneWith("")]);
    expect(await drainTmuxComposer("t:0.0", f.exec as any, { onlyWhenDrafted: true })).toBe(true);
    expect(f.sends).toEqual([...CYCLE, ...CYCLE, ...CYCLE]);
  });

  test("onlyWhenDrafted: an unreadable composer is not proof of empty", async () => {
    // A glyphless client, or a redraw that hid the box: nothing was proven, so
    // the legacy blind drain stands.
    const f = fakeExec(["no composer here"]);
    expect(await drainTmuxComposer("t:0.0", f.exec as any, { onlyWhenDrafted: true })).toBe(true);
    expect(f.sends.length).toBe(3 * CYCLE.length);
  });

  test("without the flag the keys always go, whatever the pane shows", async () => {
    const f = fakeExec([paneWith("")]);
    expect(await drainTmuxComposer("t:0.0", f.exec as any)).toBe(true);
    expect(f.sends).toEqual([...CYCLE, ...CYCLE, ...CYCLE]);
  });
});

describe("tmuxComposerText", () => {
  test("returns the prompt line plus continuation lines up to the box rule", () => {
    const pane = `⏺ done\n${"─".repeat(20)}\n❯ first\n  second\n${"─".repeat(20)}\n  status`;
    expect(tmuxComposerText(pane)).toBe(" first\n  second");
  });
  test("a boxed draft under blank lines is read, not called empty", () => {
    const rule = "─".repeat(20);
    const pane = `${rule}\n❯ \n\n\n\n  [Pasted text #2 +4 lines]<user-message from="Sam">\n  coordinate\n\n  </user-message>\n${rule}\n  week 77%`;
    expect(tmuxComposerText(pane)).toBe(" \n\n\n\n  [Pasted text #2 +4 lines]<user-message from=\"Sam\">\n  coordinate\n\n  </user-message>");
  });
  test("an unboxed composer still ends at a blank line", () => {
    expect(tmuxComposerText("› draft\n\n  gpt-6 · ~/src · title")).toBe(" draft");
  });
  test("empty composer reads blank; glyphless pane reads null", () => {
    expect(tmuxComposerText(`❯ \n${"─".repeat(20)}`)?.trim()).toBe("");
    expect(tmuxComposerText("nothing")).toBeNull();
  });
});
