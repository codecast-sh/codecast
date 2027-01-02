import { afterAll, describe, expect, test, mock } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider } from "convex/react";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import { replaceGlobals } from "../../test-helpers/globals";

// A document that is read only (a plan an agent waits on: one rule, lib/planReview planUnderRevision) leaves edit mode
// the moment it becomes read only, even when the page had already opened the editor, and offers no way back to it.
// The chrome pulls in router, store and Convex-backed children, stubbed as in documentDetailLoading.test.tsx.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, MutationObserver: dom.window.MutationObserver, ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });
// can't SSR outside the app — stub them; the branch under test is the layout's
// can't SSR outside the app — stub them; the branch under test is the layout's
// own.
mock.module("next/link", () => ({
  default: ({ href, children }: any) => <a href={String(href)}>{children}</a>,
}));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  usePathname: () => "/docs/doc1", useShellPathname: () => "/docs/doc1",
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));
mock.module("../ContextChatInput", () => ({
  ContextChatInput: () => <div data-stub="chat-input" />,
}));
// Restored afterwards: `mock.module` is process-global, so a stub left in place
// blanks MessageReview for every later file that mounts it for real (same
// discipline as mockInboxStore below).
const realMessageReview = { ...(await import("../MessageReview")) };
mock.module("../MessageReview", () => ({
  MessageReview: ({ content, conversationId, messageId }: { content: string; conversationId: string; messageId: string }) => (
    <div data-stub="message-review" data-batch={conversationId} data-message={messageId}>{content}</div>
  ),
}));
afterAll(() => mock.module("../MessageReview", () => realMessageReview));
mock.module("../DocReviewBar", () => ({
  DocReviewBar: () => <div data-stub="review-bar" />,
}));
mock.module("../workspace/Slot", () => ({
  SlotActions: () => null,
}));
mock.module("../editor/CollabDocEditor", () => ({
  CollabDocEditor: () => <div data-stub="collab-editor" />,
}));
// Belt and braces for the editor stub above: the sync library's tiptap entry
// imports `@tiptap/pm/collab`, which no bun environment resolves (tiptap 3's pm
// package has no collab export), so the real editor module can never load
// under bun test. On CI the editor stub alone did not keep it out.
mock.module("@convex-dev/prosemirror-sync/tiptap", () => ({
  useTiptapSync: () => ({ isLoading: false, initialContent: null, extension: null, create: async () => {} }),
}));
// Spread, not replaced: `mock.module` is process-global, and a sibling test
// imports `matchScore` off this module.
const realMentions = { ...(await import("../../hooks/useMentionQuery")) };
mock.module("../../hooks/useMentionQuery", () => ({
  ...realMentions,
  useMentionQuery: () => () => [],
  useActiveMentionScope: () => null,
}));
mock.module("../../hooks/useImageUpload", () => ({
  useImageUpload: () => async () => "",
}));
mock.module("../../hooks/useTitlebarHead", () => ({
  useTitlebarHead: () => ({ current: null }),
}));
const { mockInboxStore } = await import("./mockInboxStore");
let notes: Record<string, unknown[]> = {};
mockInboxStore(() => ({ reviewComments: notes }));

const { createRoot } = await import("react-dom/client");
const { DocumentDetailLayout } = await import("../DocumentDetailLayout");
const client = offlineConvexClient("https://example.convex.cloud");

const tree = (editable: boolean, reviewBar?: React.ReactNode) => (
  <ConvexProvider client={client}>
    <DocumentDetailLayout docId="doc1" title="My Doc" markdownContent="## The idea" contentReady editable={editable} reviewBar={reviewBar} onTitleChange={() => {}} backHref="/docs" />
  </ConvexProvider>
);

describe("a read only document", () => {
  test("never opens the editor and has no Edit toggle", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(() => root.render(tree(false)));
    expect(host.innerHTML).not.toContain('data-stub="collab-editor"');
    expect(host.textContent).not.toContain("Edit");
    expect(host.innerHTML).toContain('data-stub="message-review"');
    await act(() => root.unmount());
  });

  test("leaves the editor when it becomes read only, and gets the toggle back when it is editable again", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(() => root.render(tree(true)));
    expect(host.innerHTML).toContain('data-stub="collab-editor"');
    await act(() => root.render(tree(false)));
    expect(host.innerHTML).not.toContain('data-stub="collab-editor"');
    expect(host.innerHTML).toContain('data-stub="message-review"');
    expect(host.textContent).not.toContain("Edit");
    await act(() => root.render(tree(true)));
    expect(host.textContent).toContain("Edit");
    await act(() => root.unmount());
  });
});

describe("a document with its own review bar", () => {
  test("files its notes under the document's own key, apart from any session's batch", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(() => root.render(tree(false, <div data-stub="plan-bar" />)));
    const review = host.querySelector<HTMLElement>('[data-stub="message-review"]')!;
    expect({ ...review.dataset }).toMatchObject({ batch: "doc:doc1", message: "doc:doc1" });
    await act(() => root.unmount());
  });

  test("shows that bar over notes waiting under its key, never the generic one that would send them as a message", async () => {
    notes = { "doc:doc1": [{ id: "n1", messageId: "doc:doc1", blockIndex: 1, quote: "q", body: "b", createdAt: 1 }] };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(() => root.render(tree(false)));
    expect(host.innerHTML).toContain('data-stub="review-bar"');
    await act(() => root.render(tree(false, <div data-stub="plan-bar" />)));
    expect(host.innerHTML).toContain('data-stub="plan-bar"');
    expect(host.innerHTML).not.toContain('data-stub="review-bar"');
    await act(() => root.unmount());
    notes = {};
  });
});
