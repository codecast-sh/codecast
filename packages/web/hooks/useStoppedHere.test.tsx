// The stopped-here answer is read once per visit: not again while the person
// reads, again when the screen comes back (visitKey moves), and the line they
// have stays until the new answer lands. With session_recap off for the
// session's workspace it is never read and there is no line.
// Run: bun test hooks/useStoppedHere.test.tsx
import { afterAll, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";
import { realInboxStore, restoreInboxStoreAfterAll } from "../components/__tests__/mockInboxStore";
import type { StoppedHere } from "../lib/stoppedHere";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

let answer: StoppedHere | null | undefined;
const asked: unknown[] = [];
const noThrow = { ...(await import("./useQueryNoThrow")) };
afterAll(() => mock.module("./useQueryNoThrow", () => noThrow));
mock.module("./useQueryNoThrow", () => ({
  ...noThrow,
  useQueryNoThrow: (_ref: unknown, args: unknown) => {
    if (args !== "skip") asked.push(args);
    return { data: args === "skip" ? undefined : answer };
  },
}));

restoreInboxStoreAfterAll();
const { create } = await import("zustand");
const teams = (on: boolean) => [{ _id: "t1", features: on ? { session_recap: true } : {} }, { _id: "t2", features: { session_recap: true } }];
const inTeam = (id: string) => ({ _id: id, workspace: "team:t1", team_id: "t1" });
const store = create<any>(() => ({ clientState: { ui: {} }, currentUser: { _id: "me" }, sessions: {}, conversations: { c1: inTeam("c1"), c2: inTeam("c2") }, teams: teams(true) }));
mock.module("../store/inboxStore", () => ({ ...realInboxStore, useInboxStore: store }));

const { createRoot } = await import("react-dom/client");
const { useStoppedHere } = await import("./useStoppedHere");

const visit = (until: number): StoppedHere => ({ until, surface: "ios", new_count: 3, more: false });
let shown: StoppedHere | null = null;
function Probe({ id, client, visitKey }: { id: string; client?: string; visitKey: number }) {
  shown = useStoppedHere(id, client, visitKey);
  return null;
}
const render = (root: ReturnType<typeof createRoot>, props: Parameters<typeof Probe>[0]) => act(() => root.render(<Probe {...props} />));

describe("useStoppedHere", () => {
  test("reads once with the client id, holds the answer, and reads again when the visit key moves", async () => {
    const root = createRoot(document.createElement("div"));
    answer = visit(100);
    await render(root, { id: "c1", client: "win-1", visitKey: 0 });
    await render(root, { id: "c1", client: "win-1", visitKey: 0 });
    expect(shown).toEqual(visit(100));
    expect(asked).toEqual([{ conversation_id: "c1", client_id: "win-1" }]);

    // The subscription is over: a new answer on the server moves nothing while the person reads.
    answer = visit(500);
    await render(root, { id: "c1", client: "win-1", visitKey: 0 });
    expect(shown).toEqual(visit(100));
    expect(asked).toHaveLength(1);

    // The screen came back: the old line stays until the new answer lands, then it moves.
    answer = undefined;
    await render(root, { id: "c1", client: "win-1", visitKey: 1 });
    expect(shown).toEqual(visit(100));
    answer = visit(500);
    await render(root, { id: "c1", client: "win-1", visitKey: 1 });
    expect(shown).toEqual(visit(500));
    const settled = asked.length;
    await render(root, { id: "c1", client: "win-1", visitKey: 1 });
    expect(asked).toHaveLength(settled);
    act(() => root.unmount());
  });

  test("another conversation shows nothing of the last one's line, and an old client sends no id", async () => {
    const root = createRoot(document.createElement("div"));
    answer = visit(100);
    await render(root, { id: "c1", visitKey: 0 });
    expect(asked.at(-1)).toEqual({ conversation_id: "c1" });
    answer = undefined;
    await render(root, { id: "c2", visitKey: 0 });
    expect(shown).toBeNull();
    act(() => root.unmount());
  });

  test("with session_recap off for the session's team, asks nothing and shows nothing, whatever another team has on", async () => {
    const root = createRoot(document.createElement("div"));
    answer = visit(100);
    const before = asked.length;
    store.setState({ teams: teams(false) });
    await render(root, { id: "c1", visitKey: 0 });
    expect(shown).toBeNull();
    expect(asked).toHaveLength(before);

    await act(() => store.setState({ teams: teams(true) }));
    expect(shown).toEqual(visit(100));
    await act(() => store.setState({ teams: teams(false) }));
    expect(shown).toBeNull();
    act(() => root.unmount());
  });
});
