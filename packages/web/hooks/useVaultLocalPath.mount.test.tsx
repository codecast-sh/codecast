import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";
import type { VaultInfo } from "@codecast/shared/contracts";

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
const { useVaultLocalPath } = await import("./useVaultLocalPath");
const initial = useVaultStore.getState();
const originalFetch = globalThis.fetch;
const roots: ReturnType<typeof createRoot>[] = [];
const known: VaultInfo = { id: "repo", root: "/Users/ada/src/app", name: "app", added_at: 1 };
const located: VaultInfo = { id: "skill", root: "/Users/ada/.agents/skills/improve", name: "improve", added_at: 1 };
const localPath = `${located.root}/SKILL.md`;
const endpoint = { port: 12345, token: "test", deviceId: "local", tmux: true };
let requests: { url: string; resolve: (response: Response) => void; reject: (error: unknown) => void }[];

beforeEach(() => {
  requests = [];
  globalThis.fetch = ((input: string | URL | Request) => new Promise<Response>((resolve, reject) => {
    requests.push({ url: String(input), resolve, reject });
  })) as typeof fetch;
  useVaultStore.setState({
    ...initial,
    connection: "cached",
    endpoint: null,
    vaults: [known],
    activeVaultId: known.id,
    scannedAt: 1,
    files: { "README.md": { path: "README.md", mtime: 1, size: 10 } },
    selectVault: async (id) => {
      useVaultStore.setState({ activeVaultId: id, files: {}, scannedAt: null });
    },
  }, true);
});

afterEach(async () => {
  for (const root of roots.splice(0)) await act(() => root.unmount());
  useVaultStore.setState(initial, true);
  globalThis.fetch = originalFetch;
  document.body.innerHTML = "";
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom);
});

async function mount(path: string | null = localPath, device?: string) {
  const routes: string[] = [];
  const router = { replace: (href: string) => { routes.push(href); } };
  function Probe({ path }: { path: string | null }) {
    useVaultLocalPath(path, 23, router, device);
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = (next: string | null) => act(() => root.render(<Probe path={next} />));
  await render(path);
  return { routes, render };
}

const update = (state: Parameters<typeof useVaultStore.setState>[0]) => act(() => useVaultStore.setState(state));
const answer = (index: number, body: unknown, status = 200) => act(async () => {
  requests[index].resolve(Response.json(body, { status }));
});

test("cached startup waits for the endpoint, then locates, selects, scans and opens the linked file", async () => {
  const view = await mount();
  expect(requests).toHaveLength(0);
  expect(view.routes).toEqual([]);
  expect(useVaultStore.getState().opError).toBeNull();

  await update({ endpoint });
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0].url).searchParams.get("path")).toBe(localPath);
  await answer(0, { vault: located, rel: "SKILL.md" });
  expect(useVaultStore.getState().activeVaultId).toBe(located.id);
  expect(view.routes).toEqual([]);

  await update({ scannedAt: 2, files: { "SKILL.md": { path: "SKILL.md", mtime: 2, size: 12 } } });
  expect(view.routes).toEqual(["/files?f=SKILL.md&l=23"]);
  expect(useVaultStore.getState().opError).toBeNull();
});

test("connection, vault-list and scan updates do not fail or repeat a pending lookup", async () => {
  await update({ endpoint });
  const view = await mount();
  await update({ connection: "connected", scannedAt: 2, vaults: [{ ...known }] });
  await view.render(localPath);
  expect(requests).toHaveLength(1);
  expect(view.routes).toEqual([]);
  expect(useVaultStore.getState().opError).toBeNull();
  await answer(0, { vault: located, rel: "SKILL.md" });
  expect(useVaultStore.getState().activeVaultId).toBe(located.id);
});

test("leaving a file link ignores a late successful lookup", async () => {
  await update({ endpoint });
  const view = await mount();
  await view.render(null);
  await answer(0, { vault: located, rel: "SKILL.md" });
  expect(useVaultStore.getState().vaults).toEqual([known]);
  expect(useVaultStore.getState().activeVaultId).toBe(known.id);
  expect(view.routes).toEqual([]);
});

test("a stale failure cannot overwrite a newer file link", async () => {
  await update({ endpoint });
  const view = await mount();
  await view.render(`${located.root}/OTHER.md`);
  expect(requests).toHaveLength(2);
  await answer(0, { error: "no such path" }, 404);
  expect(useVaultStore.getState().opError).toBeNull();
  expect(view.routes).toEqual([]);
});

test("reconnecting replaces the lookup and ignores the old endpoint's result", async () => {
  await update({ endpoint });
  const view = await mount();
  await update({ endpoint: { ...endpoint, port: 23456 } });
  expect(requests).toHaveLength(2);
  await answer(0, { error: "forbidden" }, 403);
  expect(useVaultStore.getState().opError).toBeNull();
  await answer(1, { vault: located, rel: "SKILL.md" });
  expect(useVaultStore.getState().activeVaultId).toBe(located.id);
  expect(view.routes).toEqual([]);
});

test("a missing file reports the actual problem without discarding the deep link", async () => {
  await update({ endpoint });
  const view = await mount();
  await answer(0, { error: "no such path" }, 404);
  expect(useVaultStore.getState().opError).toBe(`${localPath} does not exist on this machine.`);
  expect(view.routes).toEqual([]);
});

test("a refused lookup preserves the link and retries when reconnected", async () => {
  await update({ endpoint });
  const view = await mount();
  await answer(0, { error: "forbidden" }, 403);
  expect(useVaultStore.getState().opError).toContain("vault locate: 403");
  expect(view.routes).toEqual([]);
  await update({ endpoint: { ...endpoint, token: "renewed" } });
  expect(useVaultStore.getState().opError).toBeNull();
  expect(requests).toHaveLength(2);
  await answer(1, { vault: located, rel: "SKILL.md" });
  expect(useVaultStore.getState().activeVaultId).toBe(located.id);
});

test("an older daemon asks for an update rather than claiming the file is missing", async () => {
  await update({ endpoint });
  const view = await mount();
  await answer(0, { error: "not found" }, 404);
  expect(useVaultStore.getState().opError).toContain("Update Codecast");
  expect(view.routes).toEqual([]);
});

test("an already cached file opens without waiting for a local connection", async () => {
  const view = await mount(`${known.root}/README.md`);
  expect(requests).toHaveLength(0);
  expect(view.routes).toEqual(["/files?f=README.md&l=23"]);
});

test("a file the scan leaves out opens from the daemon's own row for it", async () => {
  const rel = "videos/out/clip.mp4";
  const row = { path: rel, mtime: 3, size: 104_000_000, ignored: true as const };
  await update({ endpoint, connection: "connected" });
  const view = await mount(`${known.root}/${rel}`);
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0].url).searchParams.get("path")).toBe(`${known.root}/${rel}`);
  expect(useVaultStore.getState().opError).toBeNull();
  await answer(0, { vault: known, rel, entry: row });
  expect(view.routes).toEqual([`/files?f=${encodeURIComponent(rel)}&l=23`]);
  expect(useVaultStore.getState().files[rel]).toEqual(row);
  expect(useVaultStore.getState().linkedFiles[rel]).toEqual(row);
  expect(useVaultStore.getState().opError).toBeNull();
});

test("a daemon without the row still reports the file as outside the vault", async () => {
  await update({ endpoint, connection: "connected" });
  const view = await mount(`${known.root}/gone.txt`);
  await answer(0, { vault: known, rel: "gone.txt" });
  expect(useVaultStore.getState().opError).toBe(`${known.root}/gone.txt isn't in this vault.`);
  expect(view.routes).toEqual(["/files"]);
});

test("a file missing from a cached list opens anyway when the daemon cannot be asked", async () => {
  const rel = "docs/new-note.md";
  const view = await mount(`${known.root}/${rel}`);
  expect(requests).toHaveLength(0);
  await act(async () => {});
  expect(useVaultStore.getState().opError).toBeNull();
  expect(view.routes).toEqual([`/files?f=${encodeURIComponent(rel)}&l=23`]);
});

test("a failed daemon lookup opens the file rather than calling it outside the vault", async () => {
  const rel = "docs/new-note.md";
  await update({ endpoint, connection: "connected" });
  const view = await mount(`${known.root}/${rel}`);
  await answer(0, { error: "boom" }, 500);
  expect(useVaultStore.getState().opError).toBeNull();
  expect(view.routes).toEqual([`/files?f=${encodeURIComponent(rel)}&l=23`]);
});

test("a path from a teammate's machine opens the same file in this machine's checkout", async () => {
  await update({ endpoint });
  const foreign = "/Users/jason/code/app/docs/notes.md";
  const view = await mount(foreign);
  await answer(0, { error: "no such path" }, 404);
  expect(new URL(requests[1].url).searchParams.get("path")).toBe(`${known.root}/docs/notes.md`);
  await answer(1, { vault: known, rel: "docs/notes.md" });
  expect(view.routes).toEqual([`/files?path=${encodeURIComponent(`${known.root}/docs/notes.md`)}&l=23`]);
  expect(useVaultStore.getState().opError).toBeNull();
});

test("a teammate's path with no exact copy opens in the same-named checkout, where the scan can find it", async () => {
  await update({ endpoint });
  const view = await mount("/Users/jason/code/app/docs/moved.md");
  await answer(0, { error: "no such path" }, 404);
  await answer(1, { error: "no such path" }, 404);
  expect(view.routes).toEqual([`/files?path=${encodeURIComponent(`${known.root}/docs/moved.md`)}&l=23`]);
});

test("a teammate's path with no same-named checkout here says it does not exist", async () => {
  await update({ endpoint });
  const foreign = "/Users/jason/code/other/docs/gone.md";
  const view = await mount(foreign);
  await answer(0, { error: "no such path" }, 404);
  expect(requests).toHaveLength(1);
  expect(useVaultStore.getState().opError).toBe(`${foreign} does not exist on this machine.`);
  expect(view.routes).toEqual([]);
});

test("a checkout inside a big registered vault opens as its own vault, not the parent's", async () => {
  // /Users/ada/src/app is registered and holds a checkout the daemon names.
  const repo: VaultInfo = { id: "inner", root: `${known.root}/scratch/repo`, name: "repo", added_at: 2 };
  await update({ endpoint, connection: "connected", files: { "scratch/repo/a.ts": { path: "scratch/repo/a.ts", mtime: 1, size: 3 } } });
  const view = await mount(`${repo.root}/a.ts`);
  // The parent's scan lists the file, and still nothing opens before the daemon answers.
  expect(requests).toHaveLength(1);
  expect(view.routes).toEqual([]);
  await answer(0, { vault: repo, rel: "a.ts", entry: { path: "a.ts", mtime: 1, size: 3 } });
  expect(useVaultStore.getState().vaults.map((v) => v.id)).toEqual([known.id, repo.id]);
  expect(useVaultStore.getState().activeVaultId).toBe(repo.id);
  expect(view.routes).toEqual([]);
  await update({ scannedAt: 3, files: { "a.ts": { path: "a.ts", mtime: 1, size: 3 } } });
  expect(view.routes).toEqual(["/files?f=a.ts&l=23"]);
});

test("a busy daemon that times out is asked again before the link gives up", async () => {
  await update({ endpoint });
  const view = await mount();
  await act(async () => { requests[0].reject(new DOMException("signal timed out", "TimeoutError")); });
  expect(useVaultStore.getState().opError).toBeNull();
  for (let i = 0; i < 60 && requests.length < 2; i++) await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(requests).toHaveLength(2);
  await answer(1, { vault: located, rel: "SKILL.md" });
  expect(useVaultStore.getState().activeVaultId).toBe(located.id);
  expect(useVaultStore.getState().opError).toBeNull();
  expect(view.routes).toEqual([]);
});

test("a path through a symlink goes to the file where it really is", async () => {
  const at = `/files?path=${encodeURIComponent(localPath)}&l=23`;
  await update({ endpoint, connection: "connected" });
  const inside = await mount(`${known.root}/skills/improve/SKILL.md`);
  await answer(0, { vault: located, rel: "SKILL.md" });
  expect(inside.routes).toEqual([at]);
  const outside = await mount("/Users/ada/.claude/skills/improve/SKILL.md");
  await answer(1, { vault: located, rel: "SKILL.md" });
  expect(outside.routes).toEqual([at]);
});

const timeOut = (index: number) => act(async () => { requests[index].reject(new DOMException("signal timed out", "TimeoutError")); });
const asked = async (n: number) => {
  for (let i = 0; i < 60 && requests.length < n; i++) await act(() => new Promise((r) => setTimeout(r, 50)));
  expect(requests).toHaveLength(n);
};

test("a path inside a known vault that times out still reaches the other vault the daemon names", async () => {
  await update({ endpoint, connection: "connected" });
  const view = await mount(`${known.root}/skills/improve/SKILL.md`, "local");
  await timeOut(0);
  // Nothing opens under the wrong vault meanwhile.
  expect(view.routes).toEqual([]);
  await asked(2);
  await answer(1, { vault: located, rel: "SKILL.md" });
  expect(view.routes).toEqual([`/files?path=${encodeURIComponent(localPath)}&d=local&l=23`]);
  expect(useVaultStore.getState().opError).toBeNull();
});

test("a file the vault lists opens without waiting for a busy daemon", async () => {
  await update({ endpoint, connection: "connected" });
  const view = await mount(`${known.root}/README.md`);
  await timeOut(0);
  expect(view.routes).toEqual(["/files?f=README.md&l=23"]);
});
