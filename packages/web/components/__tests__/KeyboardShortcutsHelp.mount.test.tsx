import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { useInboxStore } from "../../store/inboxStore";
import { KeyboardShortcutsPanel, MenuKeyCaps } from "../KeyboardShortcutsHelp";
import { setKeyBindings } from "../../shortcuts/registry";

import { closeDomWindow } from "../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here — after the globals above — not as a static import.
const {createRoot} = await import("react-dom/client");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

test("closed content waits for first open and survives close/reopen", async () => {
  const initial = useInboxStore.getState().shortcutsPanelOpen;
  useInboxStore.setState({ shortcutsPanelOpen: false });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(() => root.render(<KeyboardShortcutsPanel />));
    const panel = container.firstElementChild as HTMLElement;
    expect(panel.style.width).toBe("0px");
    expect(container.querySelector("kbd") === null).toBe(true);
    await act(() => useInboxStore.getState().toggleShortcutsPanel());
    expect(container.firstElementChild === panel).toBe(true);
    expect(panel.style.width).toBe("320px");
    const key = container.querySelector("kbd");
    expect(key !== null).toBe(true);
    expect(container.textContent).toContain("Shortcuts");
    await act(() => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" })); });
    expect(panel.style.width).toBe("0px");
    expect(container.querySelector("kbd") === key).toBe(true);
    await act(() => useInboxStore.getState().toggleShortcutsPanel());
    expect(panel.style.width).toBe("320px");
    expect(container.querySelector("kbd") === key).toBe(true);
  } finally {
    await act(() => root.unmount());
    useInboxStore.setState({ shortcutsPanelOpen: initial });
  }
});

test("an on-screen hint follows a rebinding without remounting", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const caps = () => [...container.querySelectorAll("kbd")].map((k) => k.textContent).join(" ");
  try {
    await act(() => root.render(<MenuKeyCaps action="list.search" />));
    expect(caps()).toBe("/");
    await act(() => setKeyBindings([{ action: "list.search", keys: ["f"] }]));
    expect(caps()).toBe("F");
    await act(() => setKeyBindings([{ action: "list.search", keys: [] }]));
    expect(caps()).toBe("");
  } finally {
    setKeyBindings([]);
    await act(() => root.unmount());
  }
});

test("the editor's keys have one section, led while a code editor is on screen", async () => {
  const initial = useInboxStore.getState().shortcutsPanelOpen;
  useInboxStore.setState({ shortcutsPanelOpen: false });
  const container = document.createElement("div");
  document.body.append(container);
  const editor = document.createElement("div");
  editor.setAttribute("data-code-workspace", "");
  document.body.append(editor);
  const root = createRoot(container);
  const headings = () => [...container.querySelectorAll("[data-cc-help-heading]")].map((h) => h.textContent);
  const sectionText = (label: string) => [...container.querySelectorAll("section")].find((s) => s.querySelector("h3")?.textContent === label)?.textContent ?? "";
  try {
    await act(() => root.render(<KeyboardShortcutsPanel />));
    await act(() => useInboxStore.getState().toggleShortcutsPanel());
    expect(headings()[0]).toBe("Editor");
    const text = sectionText("Editor");
    // The app's code.* shortcuts and the keys the editor claims itself.
    for (const label of ["Go to file", "Close editor tab", "Go to definition", "Next problem", "Next agent edit", "Format document"]) expect(text).toContain(label);
    expect(sectionText("Global")).not.toContain("Close editor tab");
  } finally {
    await act(() => root.unmount());
    editor.remove();
    container.remove();
    useInboxStore.setState({ shortcutsPanelOpen: initial });
  }
});
