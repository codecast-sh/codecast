import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

mock.module("sonner", () => ({
  toast: Object.assign(() => 1, { error: () => 1, info: () => 1, success: () => 1, warning: () => 1, dismiss: () => {}, loading: () => 1, custom: () => 1, promise: (p: any) => p }),
  Toaster: () => null,
}));
import * as navigation from "next/navigation";
mock.module("next/navigation", () => ({
  ...navigation,
  useRouter: () => ({ push: () => {}, replace: () => {}, prefetch: () => {}, back: () => {} }),
  usePathname: () => "/palette",
  useSearchParams: () => new URLSearchParams(),
}));
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../store/inboxStore";
import { ThemeContext } from "../ThemeProvider";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

// The desktop palette's compose popup stays mounted after a send. The send
// empties the draft, which the start row's guess would read as "the prompt
// names no workspace" and undo: the session would be created in the guessed
// folder and then renamed to another, with its agent still in the first. From
// the send on, nothing of a start writes the session's folder.

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const LB = "/Users/me/src/littlebird";
const CC = "/Users/me/src/codecast";
const REAL_ID = "jx7000000000000000000000aftersnd"; // 32 chars => isConvexId

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const flush = async (ms = 20) => { await act(async () => { await tick(ms); }); };
const flushUntil = async (ready: () => boolean, budgetMs = 4_000) => {
  const deadline = Date.now() + budgetMs;
  while (!ready() && Date.now() < deadline) await flush(20);
  return ready();
};

function fakeConvex() {
  const client = offlineConvexClient("https://happy-otter-123.convex.cloud");
  (client as any).sync?.webSocketManager?.terminate?.();
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

function typeInto(el: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype, "value")!.set!;
  setter.call(el, value);
  const propsKey = Object.keys(el).find((k) => k.startsWith("__reactProps"));
  (el as any)[propsKey!]?.onChange?.({ target: el, currentTarget: el, nativeEvent: new w.Event("input") });
}

test("a send from a composer that stays up leaves the guessed folder alone, during the create and after it", async () => {
  expect(REAL_ID).toHaveLength(32);
  const st0 = useInboxStore.getState();
  useInboxStore.setState({
    currentUser: { _id: "user_after_send", name: "Tester" } as any,
    teams: [{ _id: "tLB", name: "Littlebird" }, { _id: "tCC", name: "Codecast" }] as any,
    recentProjects: [{ path: CC, team_id: "tCC" }, { path: LB, team_id: "tLB" }] as any,
    machineRoster: [{ device_id: "studio", label: "Mac Studio", platform: "darwin", is_remote: false, online: true, last_seen: Date.now(), local_project_roots: [LB, CC] }] as any,
    clientState: { ...st0.clientState, ui: { ...st0.clientState.ui, modern_style: true, modern_experimental: true } } as any,
    sessions: {}, conversations: {}, drafts: {}, pendingMessages: {}, pendingSessionCreates: {}, composes: [],
  } as any);
  const calls: Array<{ action: string; args: any[] }> = [];
  let landCreate!: () => void;
  const created = new Promise<void>((r) => { landCreate = r; });
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any[]) => {
    calls.push({ action, args });
    if (action === "createSession") { await created; return REAL_ID; }
    return undefined;
  });
  const { ComposeView } = await import("../ComposeView");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  // No onClose host: the standalone palette popup, which a send does not unmount.
  await act(() => root.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} }}>
      <ConvexProvider client={fakeConvex()}><ComposeView /></ConvexProvider>
    </ThemeContext.Provider>,
  ));
  await flush(50);

  const stubId = Object.keys(useInboxStore.getState().sessions)[0];
  const folder = (id: string) => (useInboxStore.getState().sessions[id] as any)?.project_path;
  expect(folder(stubId)).toBe(CC);
  const chips = () => [...container.querySelectorAll("[data-compose-starts] [data-start]")];
  expect(chips()).toHaveLength(2);

  // The prompt names the other workspace: the stub follows it.
  const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
  await act(() => { typeInto(textarea, "the leave banner overlaps in littlebird"); });
  expect(await flushUntil(() => folder(stubId) === LB)).toBe(true);

  // The guess's own move, the same write the project picker makes on a stub.
  const renames = () => calls.filter((c) => c.action === "updateSessionProject").map((c) => c.args[1]);
  expect(renames()).toEqual([LB]);

  // Enter: the create goes out with the guessed folder, and the draft empties.
  await act(() => { textarea.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await flush(100);
  const create = calls.find((c) => c.action === "createSession");
  expect(create?.args[0]).toMatchObject({ session_id: stubId, project_path: LB });
  expect(useInboxStore.getState().drafts[stubId]?.draft_message ?? "").toBe("");
  // While the create is in flight: the folder stays, no rename is sent, and the row is gone.
  expect(folder(stubId)).toBe(LB);
  expect(renames()).toEqual([LB]);
  expect(chips()).toHaveLength(0);

  // The create lands and the stub becomes the real row: still the guessed folder.
  landCreate();
  expect(await flushUntil(() => !!useInboxStore.getState().sessions[REAL_ID])).toBe(true);
  await flush(200);
  expect(folder(REAL_ID)).toBe(LB);
  expect(renames()).toEqual([LB]);
  expect(chips()).toHaveLength(0);

  await act(() => root.unmount());
  container.remove();
}, 60_000);
