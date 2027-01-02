// A file link whose row the scan lacks: the pane says "Not on disk" only when
// the daemon said so. A daemon too busy to answer, or not reached yet, is
// asked again until it does, and the file then opens by itself.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installEditorDom, settle } from "./editorDom";

installEditorDom();

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { useVaultStore } = await import("../../../store/vaultStore");
const { VaultFileView } = await import("../../vault/VaultFileView");
const { VaultNoteView } = await import("../../vault/VaultNoteView");

const vault = { id: "vault-link", root: "/Users/ada/src/family", name: "family", added_at: 1 };
const pic = "tmp/work/p2.jpg";
const realFetch = globalThis.fetch;
const roots: { unmount(): void }[] = [];
let locates = 0;
let reads = 0;
let capUp = true;
/** A port per test: the client keeps each daemon's read capability for the page's life. */
let port = 1;
/** What the daemon does with each ask; null never mentions the file. */
let locate: (n: number, rel: string) => Response | Promise<Response>;
let readFile: (n: number) => Response | Promise<Response>;

const found = (rel: string, mtime = 1) => Response.json({ vault, rel, entry: { path: rel, mtime, size: 20 } });
const gone = () => Response.json({ error: "no such path" }, { status: 404 });
const timedOut = () => Promise.reject(new DOMException("signal timed out", "TimeoutError"));

beforeEach(() => {
  locates = reads = 0;
  capUp = true;
  port++;
  locate = (_n, rel) => found(rel);
  readFile = () => new Response("# Hello\n", { headers: { "X-Vault-Mtime": "1", "X-Vault-Size": "8", ETag: "e1" } });
  globalThis.fetch = (async (input: string) => {
    const url = new URL(String(input));
    if (url.pathname === "/vault/cap" && !capUp) return timedOut();
    if (url.pathname === "/vault/cap") return Response.json({ value: "v1.a.b", expires_at: Date.now() + 7_200_000 });
    if (url.pathname === "/vault/locate") return locate(++locates, url.searchParams.get("path")!.slice(vault.root.length + 1));
    if (url.pathname === "/vault/file") return readFile(++reads);
    return new Response("{}", { status: 404 });
  }) as any;
  useVaultStore.setState({
    vaults: [vault],
    activeVaultId: vault.id,
    endpoint: { port, token: "t" } as any,
    isRemote: false,
    connection: "connected",
    files: {},
    linkedFiles: {},
    bodies: {},
    loadingPaths: {},
  });
});
afterEach(() => {
  act(() => roots.splice(0).forEach((r) => r.unmount()));
  globalThis.fetch = realFetch;
});

async function render(el: React.ReactElement): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(el);
    await settle();
  });
  return host;
}
async function until(ok: () => boolean, ms = 6000) {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await act(() => new Promise((r) => setTimeout(r, 50)));
}
const button = (host: HTMLElement, text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;

test("a daemon that times out is asked again, and the image opens by itself", async () => {
  locate = (n, rel) => (n === 1 ? timedOut() : found(rel));
  const host = await render(<VaultFileView path={pic} />);
  expect(host.textContent).not.toContain("Not on disk");
  await until(() => !!useVaultStore.getState().files[pic]);
  expect(host.querySelector("img")?.getAttribute("src")).toContain("cap=v1.a.b");
  expect(locates).toBe(2);
}, 10000);

test("a daemon that stays silent says it couldn't be read, never that the file is gone", async () => {
  locate = () => timedOut();
  capUp = false;
  const host = await render(<VaultFileView path={pic} />);
  await until(() => host.textContent!.includes("Couldn't read"));
  expect(host.textContent).toContain("Couldn't read");
  expect(host.textContent).not.toContain("Not on disk");
  locate = (_n, rel) => found(rel);
  capUp = true;
  await act(async () => { button(host, "Retry").click(); await settle(); });
  await until(() => !!host.querySelector("img"));
  expect(host.querySelector("img")).not.toBeNull();
}, 15000);

test("a boot with no endpoint yet waits for it", async () => {
  useVaultStore.setState({ endpoint: null, connection: "cached" });
  const host = await render(<VaultFileView path={pic} />);
  expect(host.textContent).not.toContain("Not on disk");
  await act(async () => { useVaultStore.setState({ endpoint: { port, token: "t" } as any, connection: "connected" }); await settle(); });
  await until(() => !!host.querySelector("img"));
  expect(host.querySelector("img")).not.toBeNull();
}, 10000);

test("the daemon's own no is what says Not on disk, and Retry finds a file written since", async () => {
  locate = () => gone();
  const host = await render(<VaultFileView path={pic} />);
  await until(() => host.textContent!.includes("Not on disk"));
  expect(host.textContent).toContain("Not on disk");
  locate = (_n, rel) => found(rel);
  await act(async () => { button(host, "Retry").click(); await settle(); });
  await until(() => !!host.querySelector("img"));
  expect(host.querySelector("img")).not.toBeNull();
});

test("an image that fails to load offers Retry, and one rewritten on disk is read again", async () => {
  const host = await render(<VaultFileView path={pic} />);
  await until(() => !!host.querySelector("img"));
  const first = host.querySelector("img")!.getAttribute("src");
  await act(async () => { host.querySelector("img")!.dispatchEvent(new window.Event("error")); await settle(); });
  expect(host.textContent).toContain("Couldn't read");
  await act(async () => { button(host, "Retry").click(); await settle(); });
  expect(host.querySelector("img")).not.toBeNull();
  await act(async () => { useVaultStore.setState({ files: { [pic]: { path: pic, mtime: 9, size: 30 } } as any }); await settle(); });
  expect(host.querySelector("img")!.getAttribute("src")).not.toBe(first);
});

test("a note behind a silent daemon is never called missing or empty, and opens when it answers", async () => {
  locate = (n, rel) => (n === 1 ? timedOut() : found(rel));
  readFile = (n) => (n === 1 ? timedOut() : new Response("# Hello\n", { headers: { "X-Vault-Mtime": "1", "X-Vault-Size": "8", ETag: "e1" } })) as any;
  const host = await render(<VaultNoteView path="notes/a.md" onNavigate={() => {}} />);
  const said: string[] = [];
  await until(() => { said.push(host.textContent!); return host.textContent!.includes("Hello"); }, 9000);
  expect(host.textContent).toContain("Hello");
  expect(said.some((t) => t.includes("does not exist") || t.includes("is empty"))).toBe(false);
}, 15000);
