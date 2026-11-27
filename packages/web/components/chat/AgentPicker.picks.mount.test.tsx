import assert from "node:assert/strict";
import { afterAll, test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import { useInboxStore } from "../../store/inboxStore";
import type { ChatChannelAgentRef } from "./chatTypes";

// ct-102756: choosing several agents for a new channel, the ones already
// picked must stay on screen while the person searches for the next one,
// whatever the query and however long the candidate list is.

const sid = (n: number) => `jx7${String(n).padStart(29, "0")}`;
const rid = (n: number) => `kr7${String(n).padStart(29, "0")}`;

const roles = Array.from({ length: 12 }, (_, i) => ({
  _id: rid(i),
  short_id: `ro-${i}`,
  name: i === 0 ? "Escalations lead" : `Role number ${i}`,
  handle: i === 0 ? "escalations" : `role${i}`,
  status: "active",
}));
const sessions = Object.fromEntries(
  Array.from({ length: 10 }, (_, i) => [
    sid(i),
    { _id: sid(i), title: i === 0 ? "Fix the login bug" : `Session number ${i}`, updated_at: 1_000 + i },
  ]),
);

const before = useInboxStore.getState();
afterAll(() => useInboxStore.setState({ orgTree: before.orgTree, orgScope: before.orgScope, sessions: before.sessions } as any));

async function mountPicker(picked: ChatChannelAgentRef[]) {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, IS_REACT_ACT_ENVIRONMENT: true });
  useInboxStore.setState({ orgTree: { roles } as any, orgScope: null, sessions: sessions as any } as any);
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { AgentPicker } = await import("./ChannelAgents");
  const root = createRoot(document.getElementById("root")!);
  await React.act(async () => root.render(<AgentPicker picked={picked} onToggle={() => {}} autoFocus={false} />));
  const type = async (q: string) => {
    const input = document.querySelector<HTMLInputElement>(".ch-picker-search input")!;
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await React.act(async () => {
      setter.call(input, q);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  };
  const text = () => document.querySelector(".ch-picker")!.textContent ?? "";
  const done = async () => {
    await React.act(async () => root.unmount());
    restore();
  };
  return { type, text, done };
}

test("picked agents stay visible while the query matches neither of them", async () => {
  const picked: ChatChannelAgentRef[] = [
    { kind: "role", role_id: rid(0), short_id: "ro-0" },
    { kind: "session", conversation_id: sid(0), short_id: sid(0).slice(0, 7) },
  ];
  const p = await mountPicker(picked);
  try {
    assert.match(p.text(), /Escalations lead/, "role pick shown before searching");
    await p.type("number 3");
    assert.match(p.text(), /Role number 3/, "the search itself works");
    assert.match(p.text(), /Escalations lead/, "picked role must stay on screen while searching for the next agent");
    assert.match(p.text(), /Fix the login bug/, "picked session must stay on screen while searching for the next agent");
  } finally {
    await p.done();
  }
}, 120_000);

test("a pick past the candidate cap is still shown as picked", async () => {
  // Role 11 sorts past the 8-role cap; session 0 is the oldest of ten, past the 8-session cap.
  const picked: ChatChannelAgentRef[] = [
    { kind: "role", role_id: rid(11), short_id: "ro-11" },
    { kind: "session", conversation_id: sid(0), short_id: sid(0).slice(0, 7) },
  ];
  const p = await mountPicker(picked);
  try {
    assert.match(p.text(), /Role number 11/, "a picked role beyond the first 8 roles must still be on screen");
    assert.match(p.text(), /Fix the login bug/, "a picked session beyond the first 8 sessions must still be on screen");
  } finally {
    await p.done();
  }
}, 120_000);
