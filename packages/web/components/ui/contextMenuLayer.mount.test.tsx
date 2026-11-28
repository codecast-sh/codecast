// The right-click menu mounts in one persistent layer under <body>, never as a
// direct child of <body>: the stylesheet's universal sibling rules make every
// arrival or removal of a body child restyle the whole page, and a menu that
// portalled to <body> did that on every open and close. A plain dropdown,
// outside any menu, still portals to <body>.
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  FocusEvent: dom.window.FocusEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).getComputedStyle ??= dom.window.getComputedStyle.bind(dom.window);
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ContextMenu, useContextMenu } = await import("./context-menu");
const { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } = await import("./dropdown-menu");

const wait = (ms = 0) => act(() => new Promise<void>((r) => setTimeout(r, ms)));
const bodyChildren = () => [...document.body.children].filter((el) => !el.hasAttribute("data-radix-focus-guard"));

let control: { openAt: (x: number, y: number, p: string) => void; close: () => void } | null = null;
function Harness() {
  const state = useContextMenu<string>();
  control = state;
  return <ContextMenu state={state}>{(p) => <DropdownMenuItem>{p}</DropdownMenuItem>}</ContextMenu>;
}

test("the menu mounts in the menu layer, and opening it again adds no child to <body>", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(<Harness />));

  await act(async () => control!.openAt(40, 40, "Rename"));
  await wait(10);
  const menu = document.querySelector("[role=menu]");
  expect(menu).toBeTruthy();
  const layer = document.querySelector("[data-cc-menu-layer]");
  expect(layer?.parentElement).toBe(document.body);
  expect(layer!.contains(menu)).toBe(true);

  await act(async () => control!.close());
  await wait(10);
  expect(document.querySelector("[role=menu]")).toBeNull();
  const between = bodyChildren();

  await act(async () => control!.openAt(60, 60, "Rename"));
  await wait(10);
  expect(document.querySelector("[role=menu]")).toBeTruthy();
  expect(bodyChildren()).toEqual(between);
  await act(async () => control!.close());
  await wait(10);
  expect(bodyChildren()).toEqual(between);
  await act(async () => root.unmount());
  host.remove();
});

test("a dropdown outside the right-click menu still portals to <body>", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <DropdownMenu open modal={false}>
      <DropdownMenuTrigger>Open</DropdownMenuTrigger>
      <DropdownMenuContent data-test-plain="">
        <DropdownMenuItem>Item</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  ));
  await wait(10);
  const content = document.querySelector("[data-test-plain]");
  expect(content).toBeTruthy();
  expect(content!.closest("[data-cc-menu-layer]")).toBeNull();
  expect(content!.closest("[data-radix-popper-content-wrapper]")?.parentElement).toBe(document.body);
  await act(async () => root.unmount());
  host.remove();
});
