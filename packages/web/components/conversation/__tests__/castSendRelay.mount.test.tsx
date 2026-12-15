import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { ReactElement } from "react";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-112099: when a session relays what the viewer said to another session
// (`cast send`), the relay must read without opening anything. Seen on replay
// rp-39383@2:07:13: a Codex session's send sat inside a folded "Actions ×4"
// group and took two expands to confirm. Each case below draws a condensed
// turn the way ConversationView does (receipt from buildTurnAggregates, the
// group collapsed) and asks for the "Message to <session>" card outside it.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { ThemeContext } = await import("../../ThemeProvider");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { AssistantBlock } = await import("../blocks/turnBlocks");
const { buildTurnAggregates } = await import("../../../lib/turnAggregates");

const client = offlineConvexClient();
type Style = "classic" | "modern";
type Call = { id: string; name: string; input: string };

const TARGET = "jx75v3dn";
const BODY = "Sagar authorizes raising concurrency from two to FOUR workers. Go ahead.";
const HEREDOC = `cast send ${TARGET} - <<'EOF'\n${BODY}\nEOF`;

let n = 0;
const call = (name: string, input: unknown): Call => ({ id: `relay-${n++}`, name, input: JSON.stringify(input) });
const bash = (command: string) => call("Bash", { command });
// Codex persists its orchestration program as one `exec` tool call; each
// `tools.exec_command(...)` inside it is a Terminal step.
const codexExec = (...cmds: string[]) =>
  call("exec", { input: cmds.map((c) => `await tools.exec_command({cmd: ${JSON.stringify(c)}});`).join("\n") });

function drawTurn(calls: Call[], style: Style, results: Record<string, { content: string; is_error?: boolean }> = {}): HTMLElement {
  const prompt = { _id: "u1", role: "user", content: "Yes, raise it to four.", timestamp: 1 } as any;
  const reply = { _id: "a1", role: "assistant", content: "Passing that on.", timestamp: 2, tool_calls: calls } as any;
  const toolResults = calls.map((c) => ({ tool_use_id: c.id, content: results[c.id]?.content ?? "sent", is_error: results[c.id]?.is_error }));
  const carrier = { _id: "u2", role: "user", content: "", timestamp: 3, tool_results: toolResults } as any;
  const messages = [prompt, reply, carrier];
  const agg = buildTurnAggregates({
    timeline: messages.map((m) => ({ type: "message" as const, data: m, timestamp: m.timestamp })),
    messages,
    userKindOf: (id) => (id === "u1" ? "normal" : "tool_result" as any),
    messageAuthors: new Map(),
    hasMoreBelow: false,
  });
  const entries = agg.receiptOf.get("a1") ?? [];
  const html = renderToStaticMarkup(
    <ConvexProvider client={client}>
      <MemoryRouter>
        <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
          {(
            <AssistantBlock
              content={reply.content}
              timestamp={2}
              messageId="a1"
              toolCalls={calls as any}
              toolResults={toolResults as any}
              density="condensed"
              condensedReceipt={entries.length ? { entries, expanded: false, onToggle: () => {} } : undefined}
            />
          ) as ReactElement}
        </ThemeContext.Provider>
      </MemoryRouter>
    </ConvexProvider>,
  );
  const host = dom.window.document.createElement("div");
  host.innerHTML = html;
  return host;
}

const text = (el: Element | null | undefined) => el?.textContent?.replace(/\s+/g, " ").trim() ?? "";

/** The relay card, read with the turn's tool group closed: who it went to and what it said. */
function relayCard(host: HTMLElement): Element | null {
  return [...host.querySelectorAll('[data-cc-row="message"]')].find((el) => text(el).includes(TARGET)) ?? null;
}

function receiptHead(host: HTMLElement): Element | null {
  return host.querySelector("[data-cc-tool-receipt]");
}

const STYLES: Style[] = ["classic", "modern"];

describe("a cast send reads outside the folded tool group, with no click (ct-112099)", () => {
  for (const style of STYLES) {
    test(`${style}: a Claude Bash heredoc send shows as Message to <session> with its body; the other tools stay folded`, () => {
      const read = call("Read", { file_path: "src/workers.ts" });
      const send = bash(HEREDOC);
      const host = drawTurn([read, send], style);
      const card = relayCard(host);
      expect(card).not.toBeNull();
      expect(text(card)).toContain("Message to");
      expect(text(card)).toContain("Sagar authorizes raising concurrency");
      // The routine Read still folds, and the folded group does not count the send.
      const head = receiptHead(host);
      expect(head).not.toBeNull();
      expect(text(head)).not.toMatch(/cast send|2 calls|ran 1 command/);
    });

    test(`${style}: a quoted-body send that failed still shows outside the group`, () => {
      const read = call("Read", { file_path: "src/workers.ts" });
      const send = bash(`cast send ${TARGET} "${BODY}"`);
      const host = drawTurn([read, send], style, { [send.id]: { content: "error: session not found", is_error: true } });
      const card = relayCard(host)!;
      expect(card).not.toBeNull();
      expect(text(card)).toContain("Sagar authorizes raising concurrency");
      expect(text(card.querySelector("[data-cc-row-meta]"))).toBe("failed");
    });

    test(`${style}: a Codex exec send claims neither sent nor failed, since the exec's result is not the send's`, () => {
      for (const result of [{ content: "error: session not found" }, { content: "ok", is_error: true }]) {
        const exec = codexExec("git status --short", HEREDOC);
        const card = relayCard(drawTurn([exec], style, { [exec.id]: result }));
        expect(card).not.toBeNull();
        expect(card!.querySelector("[data-cc-row-meta]")).toBeNull();
        expect(text(card)).not.toContain("error: session not found");
      }
    });

    test(`${style}: a Codex exec step that ran cast send (rp-39383@2:07:13) shows as Message to ${TARGET}, zero expands`, () => {
      const host = drawTurn([codexExec(HEREDOC), call("Read", { file_path: "src/workers.ts" })], style);
      const card = relayCard(host);
      expect(card).not.toBeNull();
      expect(text(card)).toContain("Message to");
      expect(text(card)).toContain("Sagar authorizes raising concurrency");
      expect(text(receiptHead(host))).not.toContain("cast send");
    });

    test(`${style}: a Codex exec step that ran a send among other commands still shows the send; the rest stay folded`, () => {
      const host = drawTurn([codexExec("git status --short", HEREDOC, "rg -n concurrency src")], style);
      const card = relayCard(host);
      expect(card).not.toBeNull();
      expect(text(card)).toContain("Sagar authorizes raising concurrency");
      expect(receiptHead(host)).not.toBeNull();
    });
  }

  test("a turn's routing names a Codex-exec send's target the way it names a Bash one", () => {
    for (const calls of [[bash(HEREDOC)], [codexExec(HEREDOC)]]) {
      const prompt = { _id: "u1", role: "user", content: "go", timestamp: 1 } as any;
      const reply = { _id: "a1", role: "assistant", content: "", timestamp: 2, tool_calls: calls } as any;
      const agg = buildTurnAggregates({
        timeline: [prompt, reply].map((m) => ({ type: "message" as const, data: m, timestamp: m.timestamp })),
        messages: [prompt, reply],
        userKindOf: () => "normal",
        messageAuthors: new Map(),
        hasMoreBelow: false,
      });
      expect(agg.routingOf.get("u1")?.sentTo).toEqual([TARGET]);
    }
  });
});
