// What a change's public link shows, beside its switch (docs/architecture/changes.md CH14).
// Run: cd packages/web && bun test --isolate components/changes/__tests__/sharedWords.mount.test.tsx
import { afterEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer } from "../../../test-helpers/missingBackend";
import { changeAnswer } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/changes/chg-1");
await installMissingBackend({ answers: {} });
await seedViewer();
const { act } = await import("react");
const { useInboxStore } = await import("../../../store/inboxStore");
const { SharedWords } = await import("../object/SharedWords");

const real = useInboxStore.getState().shareCodeChange;
const pressed: unknown[][] = [];
afterEach(() => { useInboxStore.setState({ shareCodeChange: real } as any); pressed.length = 0; });

async function look(over: Parameters<typeof changeAnswer>[1], press = false) {
  useInboxStore.setState({ shareCodeChange: async (...args: unknown[]) => void pressed.push(args) } as any);
  const page = await mountSurface(<SharedWords change={changeAnswer(1, over) as any} />);
  try {
    expect(describeFailures(page)).toBe("");
    const button = page.container.querySelector("button");
    if (press) await act(async () => button!.click());
    return { said: [...page.container.querySelectorAll<HTMLElement>("[data-change-shared-words]")].map((w) => [w.dataset.changeSharedWords, w.querySelector("b")!.textContent, w.querySelector("p")?.textContent ?? null]), button: button?.textContent ?? null };
  } finally { await page.unmount(); }
}
const own = { title: "Faster search", title_source: "person" as const, summary: "Search answers sooner.", summary_source: "writer" as const };

test("before it is on, exactly what it would show: never a task's title or a pull request's paragraph", async () => {
  expect(await look(own)).toEqual({ said: [["shown", "Faster search", "Search answers sooner."]], button: null });
  expect(await look({ ...own, title_source: "task", summary_source: "pull_request" })).toEqual({ said: [["shown", "A code change", null]], button: null });
});

test("on, what it does show, and the words it has now only when they differ, which one press puts on it", async () => {
  expect(await look({ ...own, share_token: "tok1", shared_words: { title: own.title, summary: own.summary } })).toEqual({ said: [["shown", "Faster search", "Search answers sooner."]], button: null });
  // The switch has just been pressed and the server has not answered.
  expect((await look({ ...own, share_token: "tok1" })).button).toBeNull();
  const old = await look({ ...own, share_token: "tok1", shared_words: { title: "A code change", summary: null } }, true);
  expect(old).toEqual({ said: [["shown", "A code change", null], ["next", "Faster search", "Search answers sooner."]], button: "Show the new words" });
  expect(pressed).toEqual([["chg-1", "tok1"]]);
});
