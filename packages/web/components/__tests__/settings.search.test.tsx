// The settings search finds Voice for what people type to find Read aloud.
// Run: cd packages/web && bun test --isolate components/__tests__/settings.search.test.tsx
import { expect, test } from "bun:test";
import { act } from "react";
import { installDom, installMissingBackend, seedViewer } from "../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/inbox");
await installMissingBackend();
await seedViewer();

const { useInboxStore } = await import("../../store/inboxStore");
const { MemoryRouter } = await import("react-router");
const { SettingsModal } = await import("../settings/SettingsModal");

async function searchFor(text: string): Promise<string[]> {
  useInboxStore.getState().openSettingsModal("general");
  const modal = await mountSurface(<MemoryRouter><SettingsModal /></MemoryRouter>);
  try {
    const input = modal.container.ownerDocument.querySelector<HTMLInputElement>('input[aria-label="Search settings sections"]')!;
    const win = modal.container.ownerDocument.defaultView as any;
    await act(async () => {
      Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new win.Event("input", { bubbles: true }));
    });
    return [...modal.container.ownerDocument.querySelectorAll<HTMLElement>("nav button[title]")].map((b) => b.getAttribute("aria-label")!);
  } finally {
    await modal.unmount();
  }
}

test.each(["read aloud", "Read aloud", "voice", "speak", "text to speech", "tts"])("searching Settings for %p finds Voice", async (text) => {
  expect(await searchFor(text)).toContain("Voice");
}, 60_000);

test("a word that names nothing finds nothing", async () => {
  expect(await searchFor("zzqx")).toEqual([]);
}, 60_000);
