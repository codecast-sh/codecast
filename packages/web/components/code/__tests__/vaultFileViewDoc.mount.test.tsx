// A Word document in a local vault opens as a page, where Files said "No preview". A vault on another
// machine mirrors text only, so it keeps "No preview"; a file past the vault's cap for binary files gets the
// vault's own too-large card; and a damaged file says so.
// Run: bun test components/code/__tests__/vaultFileViewDoc.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { installEditorDom, settle } from "./editorDom";

installEditorDom();

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { useVaultStore } = await import("../../../store/vaultStore");
const { VaultFileView } = await import("../../vault/VaultFileView");
await import("../CodeFileView");
await import("../../docPreview/DocPreview");
const { docxOf, p, pp, r } = await import("../../docPreview/__tests__/docxFixture");

const doc = "Plans/q3.docx";
const files = (size = 2048) => ({ [doc]: { path: doc, mtime: 1, size } }) as any;
const roots: { unmount(): void }[] = [];
afterEach(() => act(() => roots.splice(0).forEach((x) => x.unmount())));

function setVault(state: Partial<ReturnType<typeof useVaultStore.getState>>) {
  useVaultStore.setState({ activeVaultId: "vault-doc", files: files(), bodies: {}, loadingPaths: {}, endpoint: { port: 1, token: "t" } as any, isRemote: false, connection: "connected", ...state });
}
async function render(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<VaultFileView path={doc} />);
    await settle();
  });
  return host;
}
const until = async (seen: () => unknown) => {
  for (let i = 0; i < 200 && !seen(); i++) await act(() => new Promise((done) => setTimeout(done, 50)));
};
async function withFetch(answer: () => Response | Promise<Response>, run: () => Promise<void>) {
  const realFetch = globalThis.fetch;
  const realWorker = (globalThis as any).Worker;
  (globalThis as any).Worker = undefined;
  globalThis.fetch = (async (url: string) => {
    if (String(url).includes("/vault/cap")) return new Response(JSON.stringify({ value: "v1.a.b", expires_at: Date.now() + 3_600_000 }));
    return answer();
  }) as any;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
    (globalThis as any).Worker = realWorker;
  }
}

test("a vault document opens as a page with its headings and text", async () => {
  const bytes = docxOf(pp('<w:pStyle w:val="Heading1"/>', r("Budget review")) + p(r("Rent is due.")));
  await withFetch(() => new Response(bytes as any), async () => {
    setVault({});
    const host = await render();
    await until(() => host.querySelector("[aria-label=\"Document\"] h1"));
    expect(host.querySelector("[aria-label=\"Document\"] h1")?.textContent).toBe("Budget review");
    expect(host.textContent).toContain("Rent is due.");
    expect(host.textContent).not.toContain("No preview");
  });
});

test("a vault on another machine keeps its \"No preview\", since it mirrors text only", async () => {
  setVault({ isRemote: true, endpoint: null });
  const host = await render();
  expect(host.textContent).toContain("No preview");
  expect(host.querySelector("[aria-label=\"Document\"] h1")).toBeNull();
});

test("a document past the vault's own cap for binary files says its size and the limit, and is not read", async () => {
  let reads = 0;
  await withFetch(() => { reads++; return new Response("x"); }, async () => {
    setVault({ files: files(42 * 1024 * 1024) });
    const host = await render();
    expect(host.textContent).toContain("Too large");
    expect(host.textContent).toContain("42 MB · limit");
    expect(reads).toBe(0);
  });
});

test("a damaged document says it cannot be read, in the vault's own unavailable card", async () => {
  await withFetch(() => new Response("not a document"), async () => {
    setVault({});
    const host = await render();
    await until(() => host.textContent?.includes("Can't read this file"));
    expect(host.textContent).toContain("Can't read this file");
    expect(host.querySelector("[aria-label=\"Document\"] h1")).toBeNull();
  });
});
