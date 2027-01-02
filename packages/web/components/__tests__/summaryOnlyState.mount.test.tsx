import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { useInboxStore } from "../../store/inboxStore";
import { withClearedInboxStamps } from "../../store/syncProtocol";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { SummaryOnlyState } from "../conversation/SummaryOnlyState";

// A session shared as a summary offers a way to ask for the rest: the press
// shows at once, and once the server opens the session its summary mark goes.
// Run: bun test components/__tests__/summaryOnlyState.mount.test.tsx

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const ID = "jx70000000000000000000000summary";
const sent: any[] = [];
beforeEach(() => {
  sent.length = 0;
  (useInboxStore.getState() as any)._setDispatch(async (action: string, args: any) => { sent.push([action, args]); });
  useInboxStore.setState({
    sessions: {}, pending: {},
    conversations: { [ID]: { _id: ID, content_access: "summary", read_request: null, idle_summary: "Drafted notes", user: { name: "Bo" } } } as any,
  } as any);
});

function Page() {
  return <SummaryOnlyState conversation={useInboxStore((s) => s.conversations[ID]) as any} />;
}

test("Request access asks the server and shows as requested at once; a no offers it again", async () => {
  const box = w.document.createElement("div");
  w.document.body.appendChild(box);
  const root = createRoot(box as any);
  await act(async () => root.render(<Page />));
  const button = () => box.querySelector("button") as HTMLButtonElement;
  expect(box.textContent).toContain("Shared as summary by Bo");
  expect(button().textContent).toBe("Request access");

  await act(async () => button().click());
  expect(button().textContent).toBe("Requested");
  expect(button().disabled).toBe(true);
  for (let i = 0; i < 100 && !sent.length; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(sent.map(([a]) => a)).toEqual(["requestReadAccess"]);
  expect(sent[0][1]).toEqual([ID]);

  await act(async () => useInboxStore.setState((s: any) => ({ conversations: { [ID]: { ...s.conversations[ID], read_request: "denied" } } })));
  expect(button().textContent).toBe("Request access");
  expect(box.textContent).toContain("Bo declined");
  await act(async () => root.unmount());
});

test("a session opened to the viewer drops its summary mark", () => {
  useInboxStore.getState().syncRecord("conversations", ID, withClearedInboxStamps({ _id: ID, title: "Release notes" }));
  const row = useInboxStore.getState().conversations[ID] as any;
  expect(row.content_access ?? null).toBeNull();
  expect(row.read_request ?? null).toBeNull();
});
