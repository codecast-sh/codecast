// `chg-N` wherever it is named, mounted in jsdom over the gallery's changes (lib/renderGalleryChanges.ts: one in every
// state) and a server that answers by name. Proves: a pill draws its title, its track and its now in every state, with
// no state word on the line; its hover card has the whole journey and one way on; alone on its line it is a card, and
// one that waits on the reader is answered there; the task that carried a run draws as its change; a change nobody can
// read, and every change on a server without the function, keeps its id; and `cast change` rows draw what they did.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/changeReference.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, VIEWER_ID } from "../../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/conversation/x");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { EntityIdPill } = await import("../../EntityIdPill");
const { ChangePillState } = await import("../ChangePillState");
const { EntityObjectCard } = await import("../../EntityObjectCard");
const { MessageMarkdown } = await import("../../conversation/markdown");
const { CastCommandBlock } = await import("../../conversation/blocks/castBlocks");
const { codeChangeLifecycle, codeChangeView } = await import("../../../lib/changes/record");
const { GALLERY_CHANGES: C, GALLERY_CHANGE_KEYS, GALLERY_CHANGE_COMMANDS, GALLERY_CHANGE_TASKS, GALLERY_UNKNOWN_CHANGE } = await import("../../../lib/renderGalleryChanges");
const { renderGalleryRecords, GALLERY_ORG } = await import("../../../lib/renderGallery");

const NOW = Date.now();
const records = renderGalleryRecords(NOW, VIEWER_ID, `user:${VIEWER_ID}`) as Record<string, any[]>;
const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [r._id, r]));
const view = (short: string) => {
  const row = records.codeChanges.find((r) => r.short_id === short);
  return codeChangeView(row, records.codeChangeDetails.find((d) => d._id === row._id))!;
};
const view0 = (short: string) => records.codeChanges.find((r) => r.short_id === short);
const now = (short: string) => codeChangeLifecycle(view(short), { id: VIEWER_ID })?.now ?? null;

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ codeChanges: byId(records.codeChanges), codeChangeDetails: byId(records.codeChangeDetails), tasks: byId(records.tasks), sessionDecisions: byId(records.sessionDecisions) } as any);
});
let page: Awaited<ReturnType<typeof mountSurface>> | null = null;
const show = async (node: React.ReactNode) => (page = await mountSurface(<MemoryRouter initialEntries={["/conversation/x"]}>{node}</MemoryRouter>));
afterEach(async () => { await page?.unmount(); page = null; });
const $ = (sel: string, from: ParentNode = page!.container) => from.querySelector(sel) as HTMLElement;
const pill = (href: string) => $(`a.entity-ref[href="${href}"]`);
const hover = async (el: HTMLElement) => {
  await act(async () => { el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  // The card opens only for a pointer that moved (useHoverCard), and jsdom's mouse events carry no movement.
  await act(async () => { window.dispatchEvent(Object.defineProperty(new MouseEvent("mousemove"), "movementX", { value: 3 })); });
  await page!.waitFor(() => !!document.querySelector("[data-change-journey], [data-change-unread]"), 3_000);
  return document.querySelector("[data-change-journey], [data-change-unread]") as HTMLElement;
};
const run = (command: string, output: string, error = false) => show(<CastCommandBlock tool={{ id: "t1", name: "Bash", input: JSON.stringify({ command }) } as any} result={{ tool_use_id: "t1", content: output, is_error: error } as any} />);

test("in every state a pill has its title, its track and its now's glyph; the word is only spoken", async () => {
  const m = await show(<>{GALLERY_CHANGE_KEYS.map((k) => <p key={k}><EntityIdPill shortId={C[k]} /></p>)}</>);
  expect(describeFailures(m)).toBe("");
  for (const key of GALLERY_CHANGE_KEYS) {
    const at = now(C[key]);
    const a = pill(`/changes/${C[key]}`);
    expect(a, key).toBeTruthy();
    expect(a.querySelector(".entity-ref__label, .truncate")!.textContent, key).toContain(view(C[key]).title.slice(0, 20));
    const seg = a.querySelector("[data-change-segment]");
    // Nothing held says where this one is, so its pill says nothing of it.
    if (!at) { expect(seg, key).toBeNull(); continue; }
    expect([seg!.getAttribute("data-change-segment"), seg!.getAttribute("data-tone")], key).toEqual([at.stage, at.tone]);
    expect(seg!.querySelectorAll(".chg-pip").length, key).toBe(5);
    expect(seg!.querySelector(".sr-only")!.textContent, key).toContain(at.word);
    expect(seg!.querySelector(".chg-word"), key).toBeNull();
    // In a sentence it flows as words do.
    expect(a.classList.contains("entity-ref--flow"), key).toBe(true);
    // What has stopped moving steps back in muted ink, never faded; what runs, waits or needs someone does not.
    const over = ["live", "nothing_deploys", "reach_live", "landed", "reverted", "dropped"].includes(key);
    expect([a.classList.contains("text-sol-text-muted"), a.className.includes("opacity-60")], key).toEqual([over, false]);
  }
}, 30_000);

test("the hover card leads with its title and id, then the five stages, its writers and one way on", async () => {
  await show(<EntityIdPill shortId={C.reach_failed} />);
  const card = await hover(pill(`/changes/${C.reach_failed}`));
  expect(card.textContent).toContain(view(C.reach_failed).title);
  expect(card.textContent).toContain(C.reach_failed);
  expect(card.querySelectorAll("[data-stage]").length).toBe(5);
  expect($(".chj-now-word", card).textContent).toBe("Deploy failed");
  expect([...card.querySelectorAll(".chj-action")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["Open dp-90005", "/deploys?deploy=dp-90005"]]);
  expect($(".chj-writers a", card).textContent).toBe("Change states");
  // The kind is said in words: a change is never taken for a task.
  expect(document.querySelector("[data-card-kind]")!.textContent).toBe("Change");
});

test("where a page can open in place the caret stays out of the sentence, and the hover card opens it", async () => {
  const { RevealHostCtx } = await import("../../../lib/revealHost");
  await show(<RevealHostCtx.Provider value={{ hostKey: "m1" }}><p><EntityIdPill shortId={C.reach_failed} />.</p></RevealHostCtx.Provider>);
  const caret = $("button.entity-ref__expand");
  expect([caret.classList.contains("entity-ref__expand--quiet"), caret.getAttribute("aria-expanded")]).toEqual([true, "false"]);
  await hover(pill(`/changes/${C.reach_failed}`));
  const here = document.querySelector("button[data-open-here]") as HTMLElement;
  expect(here.textContent).toBe("Open here");
  await act(async () => here.click());
  expect($("button.entity-ref__expand").getAttribute("aria-expanded")).toBe("true");
  await act(async () => $("button.entity-ref__expand").click());
});

test("each now's way on goes to where it is done, and a press with a consequence only opens the change", async () => {
  const { recordAction } = await import("../../../lib/changes/recordLinks");
  const t = ((s: string, v?: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k) => String(v?.[k]))) as any;
  const act_ = (short: string) => { const a = recordAction(view(short), now(short)!, t, [{ handle: "release", short_id: "or-9" }]); return a && [a.label, a.href]; };
  const runOf = (short: string) => (view(short).runs![0] as any)._id;
  expect(act_(C.gate)).toEqual(["Answer", `/decisions/${GALLERY_ORG.decisionShort}`]);
  expect(act_(C.fixing)).toEqual(["Open the session", "/conversation/__CONVERSATION__"]);
  expect(act_(C.stopped)).toEqual(["Open to resume", `/changes/${C.stopped}`]);
  expect(act_(C.cancelled)).toEqual(["Open to ship again", `/changes/${C.cancelled}`]);
  expect(act_(C.deploy_held)).toEqual(["Open to deploy", `/changes/${C.deploy_held}`]);
  expect(act_(C.landing_unknown)).toEqual(["Open the attempt", `/workflows/runs/${runOf(C.landing_unknown)}`]);
  expect(act_(C.handed)).toEqual(["Open @release", "/org/or-9"]);
  expect(act_(C.reverted)).toEqual(["Open chg-90139", "/changes/chg-90139"]);
  // No run has it: its pull request is where it is done.
  expect(act_(C.needs_review)).toEqual(["Open #811", "/pr/gallery/changes/811"]);
  expect(act_(C.ready)).toEqual(["Open #814", "/pr/gallery/changes/814"]);
  expect(act_(C.checks_failed)).toEqual(["Open #813", "/pr/gallery/changes/813"]);
  expect(act_(C.changes_asked)).toEqual(["Open #812", "/pr/gallery/changes/812"]);
  expect(act_(C.conflicts)).toEqual(["Open #815", "/pr/gallery/changes/815"]);
  expect(act_(C.draft)).toBeNull();
  for (const key of ["checking", "landing", "in_line", "main_red", "reach_live", "dropped"] as const) expect(act_(C[key]), key).toBeNull();
});

test("no card offers one place twice, and none says a stage it has not reached line by line", async () => {
  for (const key of GALLERY_CHANGE_KEYS) {
    if (!now(C[key])) continue;
    await show(<EntityIdPill shortId={C[key]} />);
    const card = await hover(pill(`/changes/${C[key]}`));
    const to = [...card.querySelectorAll(".chj-action, .chj-foot > a")].map((a) => a.getAttribute("href"));
    expect(new Set(to).size, key).toBe(to.length);
    for (const row of card.querySelectorAll(".chj-stage")) {
      const idle = row.getAttribute("data-state") === "idle" && !row.hasAttribute("data-now");
      if (idle) expect(row.classList.contains("chj-ahead"), key).toBe(true);
    }
    // Who wrote it is the first thing its journey says.
    if (view(C[key]).writers?.length) expect($("[data-stage='work'] .chj-line", card).textContent, key).toContain(key === "pass" ? "3 sessions · 9 files" : key === "private_run" ? "1 session" : "1 session · 4 files");
    await page!.unmount(); page = null;
  }
}, 60_000);

test("a dropped change says why, and leaves out the stages that say nothing", async () => {
  await show(<><EntityIdPill shortId={C.dropped} /><EntityObjectCard refId={C.dropped} count={1} /></>);
  expect($("[data-entity-card='change'] .chr-note").textContent).toBe("One box finds both.");
  const card = await hover(pill(`/changes/${C.dropped}`));
  expect($(".chj-note", card).textContent).toBe("One box finds both.");
  expect([...card.querySelectorAll("[data-stage]")].map((s) => s.getAttribute("data-stage"))).toEqual(["work", "check"]);
});

test("a link in the hover card closes it", async () => {
  await show(<EntityIdPill shortId={C.reach_failed} />);
  const card = await hover(pill(`/changes/${C.reach_failed}`));
  await act(async () => { $(".chj-action", card).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })); });
  await page!.waitFor(() => !document.querySelector("[data-change-journey]"), 3_000);
  expect(document.querySelector("[data-change-journey]")).toBeNull();
});

const recordOnly = () => useInboxStore.setState({ codeChangeDetails: {} } as any);

test("while a change is read its pill keeps room for the state and says none; unread for good, only how it ended", async () => {
  recordOnly();
  // A server that has not answered. The gallery's rows are not its own, so it is asked as it would be for a real one.
  for (const key of ["reach_live", "dropped", "checking"] as const) {
    await show(<><ChangePillState change={view0(C[key])} reading /><hr /><ChangePillState change={view0(C[key])} reading={false} /></>);
    expect(page!.container.querySelectorAll("[data-change-room]").length, key).toBe(1);
    expect(page!.container.querySelector("[data-change-segment]"), key).toBeNull();
    expect(page!.container.querySelector("[data-change-end]")?.getAttribute("data-change-end") ?? null, key).toBe(({ reach_live: "on main", dropped: "dropped", checking: null } as Record<string, string | null>)[key]);
    expect(page!.container.innerHTML.includes("circle-help") || page!.container.innerHTML.includes("circle-question"), key).toBe(false);
    await page!.unmount(); page = null;
  }
});

test("one nobody can read says so on hover, and looks quieter than one still being read", async () => {
  answers["codeChanges:get"] = null;
  await show(<EntityIdPill shortId={GALLERY_UNKNOWN_CHANGE} />);
  const a = pill(`/changes/${GALLERY_UNKNOWN_CHANGE}`);
  expect(a.className).toContain("text-sol-text-muted");
  await act(async () => { a.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  await act(async () => { window.dispatchEvent(Object.defineProperty(new MouseEvent("mousemove"), "movementX", { value: 3 })); });
  await page!.waitFor(() => !!document.querySelector("[data-change-denied]"), 3_000);
  expect(document.querySelector("[data-change-denied]")!.textContent).toBe(`No change ${GALLERY_UNKNOWN_CHANGE} you can see`);
});

test("a writer the reader may not see is a private session and nothing else", async () => {
  await show(<EntityIdPill shortId={C.private_run} />);
  const card = await hover(pill(`/changes/${C.private_run}`));
  expect($(".chj-writers", card).textContent).toBe("Private session");
  expect(card.querySelector(".chj-writers a")).toBeNull();
});

test("a change only its list row says anything of has a card that names it and draws no stage", async () => {
  await show(<EntityIdPill shortId={C.unread} />);
  const card = await hover(pill(`/changes/${C.unread}`));
  expect(card.hasAttribute("data-change-unread")).toBe(true);
  expect(card.textContent).toContain(view(C.unread).title);
  expect(card.querySelector("[data-stage]")).toBeNull();
});

test("the task that carried a run is its change: title, track, address, and which task it was", async () => {
  await show(<p><EntityIdPill shortId={GALLERY_CHANGE_TASKS.carrier} /></p>);
  await page!.waitFor(() => !!pill(`/changes/${C.checking}`));
  expect(page!.container.querySelectorAll("a.entity-ref").length).toBe(1);
  expect($("[data-change-segment]").getAttribute("data-tone")).toBe("yellow");
  const card = await hover(pill(`/changes/${C.checking}`));
  expect($(".chr-was", card).textContent).toBe(`was ${GALLERY_CHANGE_TASKS.carrier}`);
});

test("a carrier's pill and card ask for its change under one key, whoever of them asks", async () => {
  let asked: string[] = [];
  answers["codeChanges:get"] = (args: { ref: string }) => { asked.push(args.ref); return null; };
  for (const node of [<EntityIdPill key="pill" shortId={GALLERY_CHANGE_TASKS.carrier} />, <EntityObjectCard key="card" refId={GALLERY_CHANGE_TASKS.carrier} count={1} />]) {
    asked = [];
    await show(node);
    expect([...new Set(asked)]).toEqual([C.checking]);
    await page!.unmount(); page = null;
  }
});

test("a carrier whose change the reader may not see stays the task", async () => {
  useInboxStore.setState({ codeChanges: {}, codeChangeDetails: {} } as any);
  await show(<><EntityIdPill shortId={GALLERY_CHANGE_TASKS.carrier} /><EntityObjectCard refId={GALLERY_CHANGE_TASKS.carrier} count={1} /></>);
  expect(pill("/tasks/gallerychangetask1")).toBeTruthy();
  expect($("[data-change-segment]")).toBeNull();
  expect($(".entity-card").getAttribute("aria-label")).toStartWith("Task:");
});

test("alone on its line it is a card; in a sentence, a pill; with no answer, its id", async () => {
  answers["codeChanges:get"] = null;
  await show(<MessageMarkdown content={`${C.reach_live}\n\nSee ${C.checking} for the rest.\n\n${GALLERY_UNKNOWN_CHANGE}`} />);
  expect(describeFailures(page!)).toBe("");
  expect(page!.container.querySelectorAll("[data-entity-card='change']").length).toBe(1);
  const card = $("[data-entity-card='change']");
  expect(card.textContent).toContain("Play a clip from the second it names");
  expect($(".chg-word", card).textContent).toBe("live");
  expect(card.textContent).toContain(GALLERY_CHANGE_TASKS.forTask);
  expect(pill(`/changes/${C.checking}`)).toBeTruthy();
  expect(pill(`/changes/${GALLERY_UNKNOWN_CHANGE}`).textContent).toBe(GALLERY_UNKNOWN_CHANGE);
  // The task's link is its own: a press on it leaves the card as it was.
  await act(async () => { $(".chr-task a", card).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true })); });
  expect(card.getAttribute("aria-expanded")).toBe("false");
  // Opened with the keyboard, it is the whole journey, and says its state and its id once each.
  await act(async () => { card.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(card.getAttribute("aria-expanded")).toBe("true");
  expect(card.querySelectorAll("[data-stage]").length).toBe(5);
  expect(card.querySelector("[data-change-chip]")).toBeNull();
  expect(card.textContent!.split(C.reach_live).length - 1).toBe(1);
});

test("a card that waits on the reader is answered in place; several in a row link to it", async () => {
  await show(<EntityObjectCard refId={C.gate} count={1} />);
  await page!.waitFor(() => !!$("[data-entity-card='decision']"));
  expect($("[data-entity-card='decision']").textContent).toContain("Ship now");
  expect($(".chj-action")).toBeNull();
  await page!.unmount();
  await show(<EntityObjectCard refId={C.gate} count={2} />);
  expect($("[data-entity-card='decision']")).toBeNull();
  expect($(".chj-action").getAttribute("href")).toBe(`/decisions/${GALLERY_ORG.decisionShort}`);
});

test("every cast change row draws, with the change it is about as a pill and what it wrote as text", async () => {
  for (const { command, output } of GALLERY_CHANGE_COMMANDS) {
    const failed = output.startsWith("error:");
    const m = await run(command, output, failed);
    expect(describeFailures(m), command).toBe("");
    expect($("[data-cast-change]").getAttribute("data-cc-row-tone"), command).toBe(failed ? "error" : null);
    await m.unmount();
  }
  const [create, , ls, link, edit, note, typed, off, places, drop] = GALLERY_CHANGE_COMMANDS;
  await run(create.command, create.output);
  expect($("[data-entity-card='change']").textContent).toContain(C.needs_review);
  await page!.unmount();
  await run(ls.command, ls.output);
  expect($("[data-cc-row-meta]").textContent).toBe("3 changes");
  expect($("a.entity-ref")).toBeNull();
  await page!.unmount();
  await run(link.command, link.output);
  expect(pill(`/changes/${C.needs_review}`)).toBeTruthy();
  expect(pill("/tasks/gallerychangetask2")).toBeTruthy();
  await page!.unmount();
  await run(note.command, note.output);
  expect($("[data-cc-row-sub]").textContent).toContain("so the provider drops the second");
  await page!.unmount();
  await run(typed.command, typed.output);
  expect(pill(`/changes/${C.stopped}`)).toBeTruthy();
  expect($("[data-cc-row-sub]").textContent).toBe("blockerCI never reported.");
  await page!.unmount();
  // Taking the task off is not the same row as attaching a branch.
  await run(off.command, off.output);
  expect([...page!.container.querySelectorAll("[data-cast-change-link]")].map((l) => [l.getAttribute("data-cast-change-link"), l.textContent])).toEqual([["untasked", "Off its task"]]);
  await page!.unmount();
  await run(places.command, places.output);
  expect([...page!.container.querySelectorAll("[data-cast-change-link]")].map((l) => [l.getAttribute("data-cast-change-link"), l.textContent])).toEqual([["branch", "gallery/reviewing"], ["pr", "gallery/changes#817"]]);
  await page!.unmount();
  await run(edit.command, edit.output);
  expect($("[data-cc-row-sub]").textContent).toContain("stays first however the list is sorted");
  await page!.unmount();
  await run(drop.command, drop.output);
  expect($("[data-cc-row-sub]").textContent).toContain("One box finds both.");
  // The command itself opens from the keyboard.
  await act(async () => { $("[data-cc-row-head]").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect($("[data-cc-row-detail]").textContent).toContain("cast change drop");
}, 30_000);
