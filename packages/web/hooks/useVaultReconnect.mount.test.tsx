import { afterAll, afterEach, expect, jest, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useVaultStore } = await import("../store/vaultStore");
const { RECONNECT_MS, useVaultReconnect } = await import("./useVaultReconnect");
const initial = useVaultStore.getState();
let root: ReturnType<typeof createRoot> | null = null;

afterEach(async () => {
  await act(() => root?.unmount());
  jest.useRealTimers();
  useVaultStore.setState(initial, true);
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom);
});

async function triesAfter(state: Partial<typeof initial>, waits: number): Promise<number> {
  let tries = 0;
  jest.useFakeTimers();
  useVaultStore.setState({ ...state, reconnect: async () => void tries++ });
  const Probe = () => (useVaultReconnect(), null);
  root = createRoot(document.createElement("div"));
  await act(() => root!.render(<Probe />));
  for (let i = 0; i < waits; i++) await act(async () => { jest.advanceTimersByTime(RECONNECT_MS); });
  return tries;
}

test("a daemon too slow to answer is looked for again until it is found", async () => {
  expect(await triesAfter({ connection: "no-daemon", endpoint: null, unreachableReason: "daemon-slow" }, 3)).toBe(3);
  await act(() => useVaultStore.setState({ connection: "connected", endpoint: { port: 1, token: "t" } as any }));
  let more = 0;
  useVaultStore.setState({ reconnect: async () => void more++ });
  await act(async () => { jest.advanceTimersByTime(RECONNECT_MS * 2); });
  expect(more).toBe(0);
});

test("a cached folder with no daemon keeps looking", async () => {
  expect(await triesAfter({ connection: "cached", endpoint: null }, 2)).toBe(2);
});

test("a cause only a person can clear waits for their Retry", async () => {
  expect(await triesAfter({ connection: "no-daemon", endpoint: null, unreachableReason: "no-devices" }, 2)).toBe(0);
});

test("a first scan that times out is tried again, and the folder opens", async () => {
  const vault = { id: "cold", root: "/Users/ada/src/family", name: "family", added_at: 1 };
  const endpoint = { port: 1, token: "t" } as any;
  const realFetch = globalThis.fetch;
  let scans = 0;
  globalThis.fetch = (async (input: string) => {
    const at = new URL(String(input)).pathname;
    if (at === "/vault/scan") {
      if (++scans === 1) throw new DOMException("signal timed out", "TimeoutError");
      return Response.json({ vault, files: [{ path: "a.ts", mtime: 1, size: 2 }], scanned_at: 5, repo: false });
    }
    return Response.json({ value: "v1.a.b", expires_at: Date.now() + 7_200_000 });
  }) as any;
  try {
    // As the roots call leaves it: reached, with nothing wrong so far.
    useVaultStore.setState({ connection: "discovering", endpoint, localEndpoint: endpoint, vaults: [vault], unreachableReason: "none" });
    await act(() => useVaultStore.getState().selectVault(vault.id));
    expect(useVaultStore.getState().connection).toBe("no-daemon");
    jest.useFakeTimers();
    let retry: Promise<void> | undefined;
    useVaultStore.setState({ reconnect: () => (retry = useVaultStore.getState().selectVault(vault.id)) });
    const Probe = () => (useVaultReconnect(), null);
    root = createRoot(document.createElement("div"));
    await act(() => root!.render(<Probe />));
    await act(async () => { jest.advanceTimersByTime(RECONNECT_MS); });
    jest.useRealTimers();
    await act(async () => { await retry; });
    expect(scans).toBe(2);
    expect(useVaultStore.getState().unreachableReason).toBe("none");
    expect(useVaultStore.getState().scannedAt).toBe(5);
    expect(useVaultStore.getState().files["a.ts"]).toBeDefined();
  } finally {
    globalThis.fetch = realFetch;
  }
}, 20000);
