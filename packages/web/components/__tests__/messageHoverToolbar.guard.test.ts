import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../conversation/blocks/turnBlocks.tsx", import.meta.url), "utf8");

function toolbarMarkup(attribute: string) {
  const start = source.indexOf(`<div ${attribute}`);
  return source.slice(start, source.indexOf("}>", start) + 2);
}

test("message actions stay inert until their own message is hovered or focused", () => {
  const hidden = '"opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto"';
  const userToolbar = toolbarMarkup("data-cc-user-message-toolbar");
  const assistantToolbar = toolbarMarkup("data-cc-assistant-message-toolbar");

  expect(userToolbar).toContain(hidden);
  expect(assistantToolbar).toContain(hidden);
  expect(userToolbar).not.toMatch(/:\s*"opacity-100"/);
});

test("the per-reply fork action is a named icon, with no word beside it", () => {
  const start = source.indexOf('title="Fork the conversation from this message"');
  expect(start).toBeGreaterThan(-1);
  const button = source.slice(start, source.indexOf("</button>", start));
  expect(button).toContain('aria-label="Fork from this message"');
  expect(button).toContain("<Split ");
  expect(button).not.toMatch(/>\s*Fork[^<]*</);
});

// On touch (hooks/useTapMessageActions) a tap shows one message's row. Every row
// is marked for it, a hidden row takes no taps, and the stylesheet that shows it
// applies only where there is no hover.
const system = readFileSync(new URL("../conversation/blocks/systemBlocks.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../../app/globals.css", import.meta.url), "utf8");

test("every message action row is marked for the tap that shows it", () => {
  expect(toolbarMarkup("data-cc-user-message-toolbar")).toContain("data-cc-tap-actions");
  expect(toolbarMarkup("data-cc-assistant-message-toolbar")).toContain("data-cc-tap-actions");
  const fork = source.slice(source.indexOf("data-cc-message-action"), source.indexOf("title=\"Fork the conversation from this message\""));
  expect(fork).toContain("data-cc-tap-actions");
  const rows = system.match(/<div data-cc-tap-actions className="[^"]*"/g) ?? [];
  expect(rows.length).toBe(2);
});

test("a command row's copy button takes no tap until its row is shown", () => {
  for (const row of system.match(/<div data-cc-tap-actions className="[^"]*"/g) ?? []) {
    expect(row).toContain("opacity-0 pointer-events-none");
    expect(row).toContain("group-hover:pointer-events-auto");
    expect(row).toContain("group-focus-within:pointer-events-auto");
  }
});

test("the touch rules apply with no hover only, and outrank a stuck :hover", () => {
  const block = css.slice(css.indexOf("/* Message actions on touch"));
  const rules = block.slice(block.indexOf("@media (hover: none) {"), block.indexOf("}\n}", block.indexOf("@media (hover: none) {")) + 3);
  expect(rules).toContain("[data-cc-message]:not([data-cc-tap-open]) > [data-cc-tap-actions]:not(:focus-within) { opacity: 0 !important; pointer-events: none !important; }");
  expect(rules).toContain("[data-cc-message][data-cc-tap-open] > [data-cc-tap-actions] { opacity: 1 !important; pointer-events: auto !important; }");
  expect(block.indexOf("@media (hover: none) {")).toBeLessThan(block.indexOf("@media (hover: none) and (pointer: coarse) {"));
});

test("on a coarse touch screen the buttons are 44px, wrap to the row, and hang above a headerless reply by their bottom edge", () => {
  const block = css.slice(css.indexOf("@media (hover: none) and (pointer: coarse) {\n  [data-cc-message] > [data-cc-tap-actions]"));
  const coarse = block.slice(0, block.indexOf("\n}\n"));
  expect(coarse).toContain("flex-wrap: wrap");
  expect(coarse).toContain("min-width: 44px !important; min-height: 44px !important");
  expect(coarse).toContain("[data-cc-message] > [data-cc-toolbar-above] { top: auto !important; bottom: 100%; }");
  expect(source).toContain('data-cc-toolbar-above={toolbarTop === "-top-7" || toolbarTop === "-top-6" ? "" : undefined}');
});

test("the transcript listens for the tap, and stands down while a share selection runs", () => {
  const view = readFileSync(new URL("../ConversationView.tsx", import.meta.url), "utf8");
  expect(view).toContain("useTapMessageActions(containerRef, !shareSelectionMode);");
});
