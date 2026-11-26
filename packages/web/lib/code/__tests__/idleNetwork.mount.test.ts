// The editor's idle budget against a busy repo (docs/architecture/code-editor.md,
// perf/README.md "Editor"): agents save files all day, and an open Files page
// pays for each save in store writes and daemon requests. A burst of watcher
// events is one file-table write and one git status; a hidden page asks the
// daemon nothing until it is shown, and then asks once.
import { afterAll, expect, mock, test } from "bun:test";
import { installEditorDom } from "../../../components/code/__tests__/editorDom";

installEditorDom();

const calls = { status: 0 };
const realClient = { ...(await import("../daemonClient")) };
mock.module("../daemonClient", () => ({
  ...realClient,
  fetchGitStatus: async () => {
    calls.status++;
    return { repo: true, branch: "main", head: "h1", ahead: 0, behind: 0, files: {} };
  },
}));

const { useVaultStore, _queueVaultWsEventForTests } = await import("../../../store/vaultStore");
const { holdGitStatusFeed } = await import("../git/status");

const VAULT = "vault-idle";
const FILES = 20_000;
const files: Record<string, { path: string; mtime: number; size: number }> = {};
for (let i = 0; i < FILES; i++) files[`src/m${i % 97}/f${i}.ts`] = { path: `src/m${i % 97}/f${i}.ts`, mtime: 1, size: 10 };
useVaultStore.setState({
  activeVaultId: VAULT,
  isRemote: false,
  endpoint: { url: "http://127.0.0.1:1", token: "t" } as any,
  files: files as any,
  bodies: {},
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const release = holdGitStatusFeed();
afterAll(() => release());
await wait(20);
const save = (i: number) =>
  _queueVaultWsEventForTests({ type: "change", vault: VAULT, path: `src/m${i % 97}/f${i}.ts`, mtime: 1000 + i, size: 11 } as any);

test("a burst of 500 agent saves: one file-table write, one git status", async () => {
  let writes = 0;
  const off = useVaultStore.subscribe((s, p) => void (s.files !== p.files && writes++));
  const before = calls.status;
  for (let i = 0; i < 500; i++) save(i);
  expect(writes).toBe(0);
  await wait(800);
  off();
  expect(writes).toBe(1);
  expect(calls.status - before).toBe(1);
  expect(useVaultStore.getState().files["src/m3/f3.ts"].mtime).toBe(1003);
  expect(Object.keys(useVaultStore.getState().files).length).toBe(FILES);
});

test("a hidden page asks for no git status until it is shown, then once", async () => {
  let visibility = "hidden";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  try {
    const before = calls.status;
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 20; i++) save(round * 100 + i);
      await wait(700);
    }
    expect(calls.status).toBe(before);
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await wait(20);
    expect(calls.status - before).toBe(1);
  } finally {
    delete (document as { visibilityState?: unknown }).visibilityState;
  }
});
