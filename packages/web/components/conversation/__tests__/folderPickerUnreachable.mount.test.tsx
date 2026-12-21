import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

// ct-115792: the folder picker of a new session whose machine's daemon can't
// be asked (offline, or a lookup that failed in the last 30s) said
// "no match for …" to every search. It names the machine instead, and
// recents and typed paths stay pickable. The composer's held-send notice
// opens this picker through requestFolderPick.
// Run: bun test components/conversation/__tests__/folderPickerUnreachable.mount.test.tsx

const realEndpoint = { ...(await import("../../../lib/terminal/endpoint")) };
mock.module("../../../lib/terminal/endpoint", () => ({ ...realEndpoint, getTerminalEndpoint: async () => null }));
const studio = { _id: "dev_studio", device_id: "dev-studio", display_name: "Studio Mac", label: "macOS studio.local", platform: "darwin", last_seen: 0, local_project_roots: [] };
const realMachines = { ...(await import("../../../hooks/useSessionMachines")) };
mock.module("../../../hooks/useSessionMachines", () => ({ ...realMachines, useSessionMachines: () => [studio] }));

import { act } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider } from "convex/react";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { requestFolderPick } from "../../../lib/stubNeedsFolder";

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async () => null;
  (client as any).query = async () => null;
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

test("a picker whose machine can't be asked names the machine instead of 'no match'", async () => {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const stubId = "stubunreachableabcdefghij";
  useInboxStore.setState({ sessions: { [stubId]: { _id: stubId, agent_type: "claude_code", message_count: 0 } }, conversations: {}, currentUser: { _id: "user_picker_test", name: "Tester" } } as any);
  const { ProjectSwitcher } = await import("../sessionControls");
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ConvexProvider client={fakeConvex()}>
        <ProjectSwitcher conversation={{ _id: stubId } as any} headline />
      </ConvexProvider>,
    );
  });
  // The composer's notice asks for this session's picker; it opens.
  await act(async () => { requestFolderPick(stubId); });
  const input = container.querySelector('input[placeholder="search or paste a path"]') as any;
  expect(input).not.toBeNull();
  const type = async (value: string) => {
    await act(async () => {
      const props = input[Object.keys(input).find((k) => k.startsWith("__reactProps$"))!];
      props.onChange({ target: { value } });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
  };
  await type("kb");
  const text = container.textContent ?? "";
  // A typed path stays pickable beside the notice.
  await type("/Users/me/code/kb");
  const withPath = container.textContent ?? "";
  await act(async () => { root.unmount(); });
  container.remove();
  expect(text).toContain("Can't list folders on Studio Mac");
  expect(text).not.toContain("no match");
  expect(withPath).toContain("Can't list folders on Studio Mac");
  expect(withPath).toContain("/Users/me/code/kb");
});
