import { afterAll, expect, spyOn, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { MessageNavButton } from "../MessageBrowserPopover";
import * as navigatorRows from "../../lib/messageNavigator";
import { useInboxStore } from "../../store/inboxStore";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost" });
const w = dom.window;
const restore = replaceGlobals({ window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const client = offlineConvexClient("https://example.convex.cloud");
afterAll(async () => { await client.close(); closeDomWindow(dom); restore(); });

test("moving the current-message marker does not rebuild navigator rows", async () => {
  const original = useInboxStore.getState().userMessages;
  const messages = Array.from({ length: 200 }, (_, i) => ({ _id: `prompt-${i}`, content: `Prompt ${i}`, timestamp: i }));
  useInboxStore.setState({ userMessages: { ...original, "perf-nav": messages } } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const build = spyOn(navigatorRows, "buildNavigatorRows");
  const authors = spyOn(navigatorRows, "resolveNavigatorAuthors");
  const senders = { lookup: () => undefined };
  const draw = (currentMessageId: string) => <MemoryRouter><ConvexProvider client={client}><MessageNavButton conversationId="perf-nav" senders={senders} currentMessageId={currentMessageId} /></ConvexProvider></MemoryRouter>;
  try {
    await act(async () => root.render(draw("prompt-0")));
    expect(build.mock.calls.length).toBeGreaterThan(0);
    build.mockClear();
    authors.mockClear();
    await act(async () => root.render(draw("prompt-20")));
    expect(build).not.toHaveBeenCalled();
    expect(authors).not.toHaveBeenCalled();
    expect(host.querySelector("button")?.title).toContain("200 messages");
    await act(async () => useInboxStore.setState({ userMessages: { ...original, "perf-nav": [...messages, { _id: "last", content: "New prompt", timestamp: 201 }] } } as any));
    expect(build.mock.calls.length).toBeGreaterThan(0);
    expect(host.querySelector("button")?.title).toContain("201 messages");
  } finally {
    await act(async () => root.unmount());
    build.mockRestore();
    authors.mockRestore();
    useInboxStore.setState({ userMessages: original });
    host.remove();
  }
});

test("unrelated store writes do not scan loaded message images", async () => {
  const initial = useInboxStore.getState();
  let reads = 0;
  const loaded = Array.from({ length: 200 }, (_, i) => ({
    _id: `loaded-${i}`, role: "assistant", timestamp: i, content: "answer",
    get images() { reads++; return undefined; },
  }));
  useInboxStore.setState({ messages: { ...initial.messages, "perf-nav-images": loaded }, userMessages: { ...initial.userMessages, "perf-nav-images": [{ _id: "prompt", content: "Hello", timestamp: 0 }] } } as any);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const build = spyOn(navigatorRows, "buildNavigatorRows");
  try {
    await act(async () => root.render(<MemoryRouter><ConvexProvider client={client}><MessageNavButton conversationId="perf-nav-images" senders={{ lookup: () => undefined }} currentMessageId={null} /></ConvexProvider></MemoryRouter>));
    reads = 0;
    await act(async () => {
      useInboxStore.setState({ sessions: { ...initial.sessions } });
    });
    expect(reads).toBe(0);
    build.mockClear();
    const images = [{ url: "https://example.com/image.png" }];
    await act(async () => useInboxStore.setState({ messages: {
      ...initial.messages,
      "perf-nav-images": [{ ...loaded[0], images }, ...loaded.slice(1)],
    } } as any));
    expect(build.mock.calls.at(-1)?.[3]?.["loaded-0"]).toEqual(images);
  } finally {
    await act(async () => root.unmount());
    build.mockRestore();
    useInboxStore.setState({ messages: initial.messages, userMessages: initial.userMessages, sessions: initial.sessions });
    host.remove();
  }
});
