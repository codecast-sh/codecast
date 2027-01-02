// /share/change/<token> as a stranger opens it: every state a change can be in, a link that was turned off or never
// existed, and a server that has no such function. The payloads come from the lifecycle the server reads
// (codeChanges.getShared), so a word or a tone drawn here is one that rule chose.
// Run: cd packages/web && bun test --isolate components/__tests__/sharedChange.mount.test.tsx
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { SharedCodeChange } from "@codecast/shared/contracts/codeChange";
import { CHANGE_RUN_STATES, changeLifecycle, publicNote, publicWord, type ChangeFacts } from "@codecast/shared/changeLifecycle";
import { describeFailures, installDom, installMissingBackend } from "../../test-helpers/missingBackend";

const TOKEN = "0a1b2c3d-1111-4222-8333-444455556666";
const { mountSurface } = installDom(`https://app.test/share/change/${TOKEN}`);
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
const { MemoryRouter, Routes, Route } = await import("react-router");
const { default: Page } = await import("../../app/share/change/[token]/page");
const { act } = await import("react");
const { tickCoarseClocks } = await import("../../hooks/useCoarseNow");

const MIN = 60_000, DAY = 86_400_000, NOW = Date.now();
const FACTS: ChangeFacts = { vehicle: { kind: "branch", name: "secret-branch" }, reach_read: "none" };
const shared = (facts: Partial<ChangeFacts>, more: Partial<SharedCodeChange> = {}): SharedCodeChange => {
  const all = { ...FACTS, ...facts };
  const l = changeLifecycle(all);
  return {
    short_id: "chg-12", title: "Faster search", summary: "Search answers sooner.",
    created_at: NOW - 4 * DAY, started_at: NOW - 3 * DAY, landed_at: null, closed_at: null, reverted_at: null,
    stages: l.stages.map((s) => { const note = publicNote(s, all); return { id: s.id, label: s.label, state: s.state, ...(note ? { note } : {}) }; }),
    now: { stage: l.now.stage, state: l.now.state, word: publicWord(l.now.word), tone: l.now.tone, since: l.now.since },
    ...more,
  };
};

type Preload = { __SHARE_PRELOAD__?: unknown };
const preload = (data: unknown, token = TOKEN) => { (window as Preload).__SHARE_PRELOAD__ = { kind: "change", token, now: NOW, data }; };
afterEach(() => { delete (window as Preload).__SHARE_PRELOAD__; delete answers["codeChanges:getShared"]; });

async function open<T>(look: (el: HTMLElement) => T | Promise<T>): Promise<T> {
  const page = await mountSurface(
    <MemoryRouter initialEntries={[`/share/change/${TOKEN}`]}><Routes><Route path="share/change/:token" element={<Page />} /></Routes></MemoryRouter>,
  );
  try {
    expect(describeFailures(page)).toBe("");
    return await look(page.container);
  } finally { await page.unmount(); }
}
const see = <T,>(change: SharedCodeChange, look: (el: HTMLElement) => T | Promise<T>) => { answers["codeChanges:getShared"] = change; return open(look); };
const li = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-stage="${id}"]`)!;
const states = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>("[data-stage]")].map((s) => s.dataset.state);
const cap = (s: string) => s[0]!.toUpperCase() + s.slice(1);

const landed = { state: "landed" as const, sha: "a1b2c3d4e5f6", at: NOW - DAY };
const reach = (state: any) => ({ state, targets: [{ target: "web", state, deploy: { at: NOW - 6 * MIN } }] }) as any;
const CASES: Array<[string, Partial<ChangeFacts>]> = [
  ...CHANGE_RUN_STATES.map((state): [string, Partial<ChangeFacts>] => [`run: ${state}`, { run: { state, stage: "check", live: true, since: NOW - 6 * MIN } }]),
  ["nothing yet", {}],
  ["editing", { work: { uncommitted: 2, ahead: 0, pushed: false, writers: [{ conversation_id: null, title: null, state: "working" }] } }],
  ["not shipped", { work: { uncommitted: 2, ahead: 0, pushed: false, writers: [] } }],
  ["draft", { draft: true }],
  ["checks failed", { check: { ci: "failure", review: "none", failing: ["unit tests"] } }],
  ["changes asked", { check: { ci: "success", review: "changes" } }],
  ["needs review", { check: { ci: "success", review: "required" } }],
  ["ready to land", { check: { ci: "success", review: "approved" } }],
  ["conflicts", { land: { state: "conflict" } }],
  ["landed, reach unread", { land: landed, unread: { check: "none" } }],
  ["landed, deploys nothing", { land: landed, reach_read: "read" }],
  ...["live", "going_out", "queued", "failed", "rolled_back", "waiting"].map((s): [string, Partial<ChangeFacts>] => [`reach: ${s}`, { land: landed, reach: reach(s) }]),
  ["reverted", { land: landed, reach: reach("live"), reverted: { at: NOW } }],
  ["dropped", { closed: { at: NOW, reason: "dropped" } }],
  ["unknown", { unread: { check: "none" } }],
];

describe("every state", () => {
  for (const [name, facts] of CASES) test(name, async () => {
    const c = shared(facts);
    await see(c, (el) => {
      const pill = el.querySelector<HTMLElement>(".chs-now")!;
      expect(pill.textContent!.startsWith(cap(c.now.word))).toBe(true);
      expect(pill.dataset.tone).toBe(c.now.tone);
      expect(states(el)).toEqual(c.stages.map((s) => s.state));
      expect([...el.querySelectorAll("[data-stage] b")].map((b) => b.textContent)).toEqual(["Work", "Check", "Land", "Deploy", "Live"]);
      // One stage is the now, for the eye and for a screen reader, and each of the others says what its bar means.
      expect([...el.querySelectorAll<HTMLElement>("[aria-current=step]")].map((s) => [s.dataset.stage, s.querySelector(".sr-only")!.textContent])).toEqual([[c.now.stage, cap(c.now.word)]]);
      for (const s of c.stages) {
        const row = li(el, s.id);
        expect(row.querySelector(".sr-only, .chs-times > span")?.textContent).toBeTruthy();
        // A bar only its look explains says what it is in words anybody reads, and nothing is kept for a mouse.
        expect(row.querySelector(".chs-times > span")?.textContent).toBe(["skipped", "unknown"].includes(s.state) ? s.note : undefined);
        expect(row.title).toBe("");
        // Its state is a mark as well as a colour.
        expect(!!row.querySelector("b svg")).toBe(s.state !== "idle");
      }
      // Nothing has happened in the now yet, or nothing is known of it: its bar is empty.
      expect(li(el, c.now.stage).dataset.hollow).toBe(["idle", "waiting", "unknown"].includes(c.now.state) ? "" : undefined);
      expect(el.textContent).not.toMatch(/undefined|null|NaN|Invalid/);
    });
  }, 60_000);
});

test("it says what it is first, then where it stands, then its id", async () => {
  await see(shared({ land: landed, reach: reach("live") }), (el) => {
    expect([...el.querySelector(".share-badges")!.children].map((b) => b.textContent)).toEqual(["Code change", "Live", "chg-12"]);
    expect(el.querySelector(".chs-kind svg")).not.toBeNull();
    expect(el.querySelector(".share-kind")!.textContent).toBe("shared code change");
  });
}, 60_000);

test("a live change says when it went live, and one that failed, went back or was stopped says when", async () => {
  const at = NOW - 2 * 3_600_000;
  const under = (facts: Partial<ChangeFacts>, more: Partial<SharedCodeChange>, stage: string) => see(shared(facts, more), (el) => li(el, stage).querySelector(".chs-times")!.textContent);
  // Under a stage of the same name the name is not said twice.
  expect(await under({ land: landed, reach: reach("live") }, { landed_at: NOW - DAY, live_at: at }, "live")).toBe("2h ago");
  expect(await under({ land: landed, reach: reach("failed") }, { landed_at: NOW - DAY, stopped_at: at }, "deploy")).toBe("Deploy failed 2h ago");
  expect(await under({ land: landed, reach: reach("rolled_back") }, { landed_at: NOW - DAY, live_at: NOW - DAY, stopped_at: at }, "live")).toBe("1d agoRolled back 2h ago");
  expect(await under({ run: { state: "cancelled", stage: "check", live: false, who: "Somebody" } }, { stopped_at: at }, "check")).toBe("Stopped 2h ago");
}, 60_000);

test("a stage that is skipped or unknown says why where its time would be", async () => {
  const notes = (el: HTMLElement) => ["work", "check", "land", "deploy", "live"].map((id) => li(el, id).querySelector(".chs-times > span")?.textContent ?? "");
  await see(shared({ land: landed, reach_read: "read", unread: { check: "none" } }), (el) => expect(notes(el)).toEqual(["", "Not recorded", "", "Not on its path", "Not on its path"]));
  await see(shared({ unread: { check: "unreadable" } }), (el) => expect(notes(el)).toEqual(["", "Not public", "", "", ""]));
}, 60_000);

test("a change dropped before anybody started it draws nothing done: an empty bar, and when it was dropped", async () => {
  await see(shared({ closed: { at: NOW - DAY, reason: "dropped" } }, { started_at: null, closed_at: NOW - DAY }), (el) => {
    expect(li(el, "work").dataset.hollow).toBe("");
    expect(li(el, "work").querySelector(".chs-times")!.textContent).toBe("Created 4d agoDropped 1d ago");
  });
}, 60_000);

test("the times keep up while the page stays open", async () => {
  const real = Date.now;
  await see(shared({ land: landed, reach: reach("live") }, { landed_at: real(), live_at: real() }), async (el) => {
    const said = () => li(el, "land").querySelector("time")!.textContent;
    expect(said()).toBe("Landed just now");
    try {
      Date.now = () => real() + 2 * 3_600_000;
      await act(async () => tickCoarseClocks());
      expect(said()).toBe("Landed 2h ago");
    } finally { Date.now = real; }
  });
}, 60_000);

test("each time sits under the stage it belongs to, exact on hover, and is said once", async () => {
  await see(shared({ land: landed, reach: reach("live") }, { landed_at: NOW - DAY }), (el) => {
    expect(li(el, "work").querySelector("time")!.textContent).toBe("Started 3d ago");
    const time = li(el, "land").querySelector("time")!;
    expect([time.textContent, time.dateTime]).toEqual(["Landed 1d ago", new Date(NOW - DAY).toISOString()]);
    expect(time.title).toContain(String(new Date(NOW - DAY).getFullYear()));
    expect(el.querySelectorAll("time")).toHaveLength(2);
    // Settled: no elapsed time after the word.
    expect(el.querySelector(".chs-now")!.textContent).toBe("Live");
  });
  await see(shared({ land: landed, reach: reach("live"), reverted: { at: NOW } }, { landed_at: NOW - DAY, reverted_at: NOW - 2 * 3_600_000 }), (el) => {
    expect(li(el, "live").textContent).toContain("Reverted 2h ago");
  });
  await see(shared({ closed: { at: NOW, reason: "dropped" } }, { started_at: null, closed_at: NOW - DAY }), (el) => {
    expect(li(el, "work").textContent).toContain("Created 4d ago");
    expect(li(el, "work").textContent).toContain("Dropped 1d ago");
    expect(el.textContent).not.toContain("Closed");
  });
  // Its pull request ended and its run went on: nothing has closed.
  await see(shared({ closed: { at: NOW }, run: { state: "checking", stage: "check", live: true } }, { closed_at: NOW - DAY }), (el) => expect(el.textContent).not.toContain("Closed"));
}, 60_000);

test("a change in motion says for how long", async () => {
  await see(shared({ land: landed, reach: reach("going_out") }, { landed_at: NOW - DAY }), (el) => expect(el.querySelector(".chs-now time")!.textContent).toBe("6m"));
}, 60_000);

test("with no summary the track follows the title, and nothing empty stands between them", async () => {
  await see(shared({}, { summary: null, title: "A code change" }), (el) => {
    expect(el.querySelector("h1")!.textContent).toBe("A code change");
    expect(el.querySelector(".share-prose")).toBeNull();
    expect(el.querySelector(".share-col")!.children).toHaveLength(2);
  });
}, 60_000);

test("nothing but the public words is on the page: a name in the summary stays the text it is", async () => {
  await see(shared({}, { summary: "Search answers sooner. Part of ct-500." }), (el) => {
    expect(el.querySelector(".share-prose")!.textContent).toContain("Part of ct-500.");
    expect(el.textContent).not.toContain("secret-branch");
    // Only the way to codecast itself and what the summary's own references make of themselves.
    expect([...el.querySelectorAll("a")].filter((a) => !a.closest(".share-prose")).map((a) => a.getAttribute("href"))).toEqual(["https://codecast.sh", "https://codecast.sh"]);
  });
}, 60_000);

test("a link that was turned off reads as closed, over whatever was loaded with the page", async () => {
  preload(shared({}));
  answers["codeChanges:getShared"] = null;
  await open((el) => {
    expect(el.textContent).toContain("This link is closed");
    expect(el.textContent).toContain("It doesn't open a code change. Whoever sent it can share a new one.");
    // A way on to codecast, and no link to copy.
    expect([...el.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["codecast"]);
    expect(el.querySelector("button")).toBeNull();
    expect(el.textContent).not.toContain("Faster search");
  });
}, 60_000);

test("a token nobody made reads as closed", async () => {
  preload(null);
  await open((el) => expect(el.querySelector("h1")!.textContent).toBe("This link is closed"));
}, 60_000);

test("a server without the function: the page loaded with the change stands, and without one it offers to try again", async () => {
  preload(shared({}));
  await open((el) => expect(el.querySelector("h1")!.textContent).toBe("Faster search"));
  // What was loaded for another link is not this one's.
  preload(shared({}), "another-token");
  await open((el) => {
    expect(el.querySelector("h1")!.textContent).toBe("This code change could not be loaded");
    expect([...el.querySelectorAll("button")].map((b) => [b.textContent, b.className])).toEqual([["Try again", "share-copy"]]);
    expect(el.querySelector(".share-mark")).not.toBeNull();
    expect(el.querySelector(".lucide-unlink")).toBeNull();
  });
}, 60_000);

test("its colours are the theme's own, so light and dark both hold", () => {
  const css = readFileSync(new URL("../../app/share/change/change.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  expect(css).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  for (const tone of ["yellow", "blue", "orange", "red", "green", "dim"]) expect(css).toContain(`[data-tone="${tone}"]`);
});
