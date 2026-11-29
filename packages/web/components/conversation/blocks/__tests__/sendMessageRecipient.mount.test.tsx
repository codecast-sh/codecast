import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../../test-helpers/globals";
import { closeDomWindow } from "../../../../test-helpers/domGlobals";

// ct-103517: a SendMessage row's recipient chip. A message sent to a subagent
// by its raw agent id (Claude Code's Task subagents are addressed that way; the
// child conversation's session_id is `agent-<id>`) must open that child, just
// as a message sent by name does, and a chip that opens nothing must not look
// like one that does. The props come from the real conversation query, built
// into the map the way ConversationView builds agentNameToChildMap.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { makeFakeDb } = await import("@codecast/convex/convex/testDb");
const { getConversationWithMeta } = await import("@codecast/convex/convex/conversations");
const { SendMessageBlock } = await import("../toolBlocks");

const OWNER = "users_owner";
const PARENT = "conversations_parent";
const CHILD = "conversations_child";
const AGENT_ID = "a027e830342fc2cd5";
const AGENT_NAME = "Audit the chip";

async function conversationPayload() {
  const conv = (_id: string, fields = {}) => ({ _id, user_id: OWNER, title: _id, started_at: 1, updated_at: 1, ...fields });
  const db = makeFakeDb({
    users: [{ _id: OWNER, name: "Owner" }],
    conversations: [
      conv(PARENT, { session_id: "parent-session" }),
      conv(CHILD, {
        session_id: `agent-${AGENT_ID}`,
        parent_conversation_id: PARENT,
        parent_message_uuid: "spawn-1",
        is_subagent: true,
        subagent_description: AGENT_NAME,
      }),
    ],
    messages: [],
  });
  return (getConversationWithMeta as any)._handler(
    { db, auth: { getUserIdentity: async () => ({ subject: `${OWNER}|session` }) } },
    { conversation_id: PARENT },
  );
}

// ConversationView's agentNameToChildMap, from the payload.
function childMapOf(conversation: any): Record<string, string> | undefined {
  const entries = conversation?.agent_name_entries;
  if (Array.isArray(entries)) {
    const map: Record<string, string> = {};
    for (const [name, childId] of entries) {
      if (typeof name !== "string" || typeof childId !== "string") continue;
      map[name] = childId;
    }
    return map;
  }
  return conversation?.agent_name_map as Record<string, string> | undefined;
}

async function renderChip(recipient: string) {
  const payload = await conversationPayload();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const tool = { id: "t1", name: "SendMessage", input: JSON.stringify({ type: "message", recipient, summary: "check the chip", content: "hi" }) } as any;
  await act(async () => {
    root.render(<MemoryRouter><SendMessageBlock tool={tool} agentNameToChildMap={childMapOf(payload)} /></MemoryRouter>);
  });
  const head = host.querySelector("[data-cc-row-head]")!;
  const chip = Array.from(head.children).find(el => /@/.test(el.textContent ?? "") || el.getAttribute("title")?.includes(recipient)) as HTMLElement | undefined;
  const cleanup = () => { act(() => root.unmount()); host.remove(); };
  return { chip, head, cleanup };
}

describe("SendMessage recipient chip (ct-103517)", () => {
  test("a subagent addressed by its raw agent id links to its child conversation, named", async () => {
    const { chip, head, cleanup } = await renderChip(AGENT_ID);
    try {
      const link = head.querySelector("a");
      expect(link?.getAttribute("href")).toBe(`/conversation/${CHILD}`);
      expect(link?.textContent ?? "").toContain(AGENT_NAME);
      expect(link?.textContent ?? "").not.toBe(`@${AGENT_ID}`);
      expect(chip).toBeDefined();
    } finally { cleanup(); }
  });

  test("a subagent addressed by name still links to the same child", async () => {
    const { head, cleanup } = await renderChip(AGENT_NAME);
    try {
      expect(head.querySelector("a")?.getAttribute("href")).toBe(`/conversation/${CHILD}`);
    } finally { cleanup(); }
  });

  test("a recipient that resolves to nothing is a plain chip, not styled like the link", async () => {
    const linked = await renderChip(AGENT_NAME);
    const linkedClass = linked.head.querySelector("a")?.className ?? "";
    linked.cleanup();

    const { chip, head, cleanup } = await renderChip("a0000000000000000");
    try {
      expect(head.querySelector("a")).toBeNull();
      expect(chip).toBeDefined();
      const cls = chip!.className;
      expect(cls).not.toMatch(/(^|\s)hover:/);
      expect(cls).not.toMatch(/cursor-pointer/);
      // Visually distinct: the linked chip's look minus its hover affordance
      // must not be what the dead chip wears.
      const linkedBase = linkedClass.split(/\s+/).filter(c => c && !c.startsWith("hover:") && c !== "transition-colors").sort().join(" ");
      const deadBase = cls.split(/\s+/).filter(Boolean).sort().join(" ");
      expect(deadBase).not.toBe(linkedBase);
    } finally { cleanup(); }
  });
});
