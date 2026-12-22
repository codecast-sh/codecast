// bun test preload (packages/web/bunfig.toml): runs once before every test file.
//
// The sync library's tiptap entry imports `@tiptap/pm/collab`, a subpath the
// tiptap 3 prosemirror package does not export; the app resolves it through the
// vite alias, bun has no alias, so under bun test the real CollabDocEditor
// could never load. A test that loaded it anyway (route warmups import every
// shell page) left a failed module record that no later `mock.module` could
// replace, and the next file to link DocumentDetailLayout died on it. Stubbing
// the hook here keeps the editor loadable everywhere; nothing under bun test
// can exercise the real sync, so nothing loses coverage.
import { mock, setDefaultTimeout } from "bun:test";
import { dirname, join } from "node:path";

// A mount test loads the app's modules inside its first test, and on a busy host with a cold disk that alone passes
// bun's 5 s limit (20 s seen, ct-116973). The test is then torn down mid-body and reports "document is not defined".
// bunfig.toml has no such setting. This also overrides `bun test --timeout`, which a preload cannot read, so it is the
// longest limit any web test run asks for; a test's own limit still wins. Under --parallel or --isolate (CI) and for a
// file run alone it reaches every file; in one serial run of many files bun applies it to the first only.
setDefaultTimeout(240_000);

// The auth principal tracker (lib/authPrincipal) captures `localStorage` once,
// when the store first loads. Bun has none, so a file that loads the store
// before any fixture installs one left the tracker with no storage for the
// whole process: every later signed-in cache test read no principal and its
// writes never reached disk, only in the full run. One storage from the start
// keeps the tracker and the fixtures on the same object.
if (typeof (globalThis as { localStorage?: unknown }).localStorage === "undefined") {
  const items = new Map<string, string>();
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() { return items.size; },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => { items.set(k, String(v)); },
    removeItem: (k: string) => { items.delete(k); },
    clear: () => { items.clear(); },
  };
}

mock.module("@convex-dev/prosemirror-sync/tiptap", () => ({
  useTiptapSync: () => ({ isLoading: false, initialContent: null, extension: null, create: async () => {} }),
}));

// @pierre/diffs draws in a shadow root after Shiki loads, which never happens
// under bun test; DiffView's tests read a light-DOM stand-in instead
// (test-helpers/pierreFileDiff.tsx). The real exports stay, so anything else
// the package provides behaves as in the app.
//
// Its shadow-root host registers itself on evaluation wherever HTMLElement
// exists. Under --isolate the module evaluates again inside a test's realm,
// and most test DOMs install jsdom's HTMLElement but no customElements, so the
// registration threw mid-test in whichever file it landed (walkie, org). The
// stand-in draws no shadow root, so the host stays unregistered.
mock.module(join(dirname(Bun.resolveSync("@pierre/diffs", import.meta.dir)), "components", "web-components.js"), () => ({ DiffsContainerLoaded: true }));
const pierreReact = await import("@pierre/diffs/react");
const { FileDiffStandIn } = await import("./pierreFileDiff");
mock.module("@pierre/diffs/react", () => ({ ...pierreReact, FileDiff: FileDiffStandIn }));
// With Pierre's drawing stood in, there is nothing to load first: a diff gets
// its renderer at once instead of the plain-text fallback.
const diffSetup = await import("../components/diff/pierre");
const { PierreDiff, diffLanguage } = await import("../components/diff/PierreDiff");
mock.module("../components/diff/pierre", () => ({
  ...diffSetup,
  useDiffRenderer: (name: string, language?: string) => ({ PierreDiff, lang: diffLanguage(name, language) }),
}));

// Radix picks its layout effect once, when the shim first evaluates:
// React's useLayoutEffect if a `document` exists then, else a no-op. Files run
// in one process, so a DOM-less model test that happens to load Radix first
// (through the store) leaves the no-op for every later mount test, and a
// Portal, which mounts from a layout effect, never draws: a dialog opened in
// a mount test is missing only in the full run. Every installed copy of the
// shim resolves to React's own here, whatever loads it first.
{
  const React = await import("react");
  const store = join(import.meta.dir, "..", "..", "..", "node_modules", ".bun");
  for (const pkg of new Bun.Glob("@radix-ui+react-use-layout-effect*/node_modules/@radix-ui/react-use-layout-effect/dist/index.{mjs,js}").scanSync({ cwd: store, absolute: true })) {
    mock.module(pkg, () => ({ useLayoutEffect: React.useLayoutEffect }));
  }
}
