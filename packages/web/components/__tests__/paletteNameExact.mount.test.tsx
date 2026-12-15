import { dom, w, restoreGlobals } from "./fixtures/composeDom";
import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { Command } from "cmdk";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import { paletteItemScore, paletteNamedValue } from "../../lib/paletteActions";

// Typing a channel's or a doc's name puts it above the session hits.
// cmdk 1.1.1 sorts rows inside a group by score but leaves groups in mount
// order, so the palette mounts a group holding an exact name above Sessions
// itself (objectGroups in CommandPalette).
// Run: bun test components/__tests__/paletteNameExact.mount.test.tsx

w.HTMLElement.prototype.scrollIntoView = () => {};

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

async function render(search: string) {
  const container = w.document.createElement("div");
  w.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <Command filter={paletteItemScore}>
        <Command.Input value={search} />
        <Command.List>
          <Command.Group heading="Sessions">
            <Command.Item value="__recent__ One-way call audio bug|||c1">One-way call audio bug</Command.Item>
          </Command.Group>
          <Command.Group heading="Chat">
            <Command.Item value={`${paletteNamedValue("__chat__", "core-infra")}|||ch2`}>core-infra</Command.Item>
            <Command.Item value={`${paletteNamedValue("__chat__", "core")}|||ch1`}>core</Command.Item>
          </Command.Group>
        </Command.List>
      </Command>,
    );
  });
  await act(async () => {});
  const groups = [...container.querySelectorAll("[cmdk-group-heading]")].map((g) => g.textContent);
  const chat = [...container.querySelectorAll('[cmdk-group][data-value="Chat"] [cmdk-item]')].map((i) => i.textContent);
  await act(async () => { root.unmount(); });
  container.remove();
  return { groups, chat };
}

test("cmdk ranks rows inside a group by score and keeps groups in mount order", async () => {
  // If cmdk starts sorting groups, the palette's own ordering and cmdk's both apply: recheck objectGroups.
  const { groups, chat } = await render("#core");
  expect(groups).toEqual(["Sessions", "Chat"]);
  expect(chat).toEqual(["core", "core-infra"]);
});

test("the palette mounts groups with an exact name above Sessions", () => {
  const palette = readFileSync(join(import.meta.dir, "../CommandPalette.tsx"), "utf8");
  const lead = palette.indexOf("{objectGroups(true)}");
  const sessions = palette.indexOf('heading={query.trim() ? t("Sessions") : t("Recent Sessions")}');
  const rest = palette.indexOf("{objectGroups(false)}");
  expect(lead).toBeGreaterThan(0);
  expect(sessions).toBeGreaterThan(lead);
  expect(rest).toBeGreaterThan(sessions);
});
