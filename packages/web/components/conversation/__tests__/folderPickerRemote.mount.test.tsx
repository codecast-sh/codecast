import { dom, w, restoreGlobals } from "../../__tests__/fixtures/composeDom";
import { afterAll, expect, mock, test } from "bun:test";

// The folder picker of a new session routed at another of the person's machines lists that machine's folders (through
// the backend: lib/remoteFolders.ts), says it is asking while the answer is on its way, and names the machine when it
// cannot be asked at all.
// Run: bun test --isolate components/conversation/__tests__/folderPickerRemote.mount.test.tsx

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


let mode: "answer" | "silent" = "answer";
let requested: any[] = [];
function fakeConvex() {
  const client = offlineConvexClient("https://example.convex.cloud");
  (client as any).mutation = async (_ref: any, args: any) => { requested.push(args); return { command_id: "cmd1" }; };
  (client as any).query = async () => (mode === "silent" ? { executed_at: undefined } : {
    executed_at: 1,
    result: JSON.stringify({ home: "/home/me", path: "/home/me/code", exists: true, dirs: [{ name: "remote-proj", path: "/home/me/code/remote-proj", repo: true }] }),
  });
  (client as any).watchQuery = () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, localQueryLogs: () => undefined, journal: () => undefined });
  return client;
}

async function openPicker() {
  (useInboxStore.getState() as any)._setDispatch(async () => undefined);
  const stubId = "stubremotefoldersabcdefghi";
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
  await act(async () => { requestFolderPick(stubId); });
  const input = container.querySelector('input[placeholder="search or paste a path"]') as any;
  expect(input).not.toBeNull();
  const type = async (value: string, ms: number) => {
    await act(async () => {
      const props = input[Object.keys(input).find((k) => k.startsWith("__reactProps$"))!];
      props.onChange({ target: { value } });
    });
    await act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  };
  const enter = async () => {
    await act(async () => {
      const props = input[Object.keys(input).find((k) => k.startsWith("__reactProps$"))!];
      props.onKeyDown({ key: "Enter", preventDefault: () => {}, stopPropagation: () => {} });
    });
  };
  const path = () => (useInboxStore.getState().sessions as any)[stubId]?.project_path;
  return { container, root, type, enter, path };
}

test("the folders of the routed machine are listed in the picker, with a sign while they are asked", async () => {
  mode = "silent";
  requested = [];
  const { container, root, type } = await openPicker();
  await type("~/code/", 100);
  // The picker's first render of a listing is slow under jsdom, so the sign is waited for rather than timed.
  for (let waited = 0; waited < 4_000 && !container.querySelector("[data-cc-folders-asking]"); waited += 100) await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  const asking = container.querySelector("[data-cc-folders-asking]")?.textContent ?? "";
  const whileAsking = container.textContent ?? "";
  mode = "answer";
  await type("/home/me/code/r", 100);
  for (let waited = 0; waited < 4_000 && !(container.textContent ?? "").includes("remote-proj"); waited += 100) await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  const text = container.textContent ?? "";
  await act(async () => { root.unmount(); });
  container.remove();
  expect(asking).toBe("Listing folders on Studio Mac");
  expect(whileAsking).not.toContain("no match");
  expect(requested[0]).toEqual({ device_id: "dev-studio", op: "dirs", folder: "~/code" });
  expect(text).toContain("remote-proj");
  expect(text).not.toContain("Can't list folders");
  expect(container.querySelector("[data-cc-folders-asking]")).toBeNull();
});

test("a folder the routed machine does not list is opened, never created from here; one it lists is picked", async () => {
  mode = "answer";
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (url: any) => { fetched.push(String(url)); throw new Error("no loopback"); }) as any;
  try {
    const { container, root, type, enter, path } = await openPicker();
    const shown = async (word: string) => {
      for (let waited = 0; waited < 4_000 && !(container.textContent ?? "").includes(word); waited += 100) await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
      return container.textContent ?? "";
    };
    await type("/home/me/code/", 100);
    expect(await shown("remote-proj")).toContain("remote-proj");
    await type("/home/me/code/new", 400);
    const absent = await shown("open ");
    expect(absent).toContain("open ~/code/new");
    expect(absent).not.toContain("create");
    await type("/home/me/code/remote", 100);
    await shown("remote-proj");
    await enter();
    expect(path()).toBe("/home/me/code/remote-proj");
    expect(fetched.filter((u) => u.includes("/fs/mkdir"))).toEqual([]);
    await act(async () => { root.unmount(); });
    container.remove();
  } finally {
    globalThis.fetch = realFetch;
  }
});
