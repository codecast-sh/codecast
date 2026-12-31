// Finding a change (docs/architecture/changes.md CH13), over the gallery's changes: by title, id, branch and pull request
// number in Cmd+K and on the search page; the old `ct-N` of a task that only carried its run finds it, and that task is
// no hit of its own; the right-click menu of any link to it; its row in recents and in the undo timeline; and what a
// `cast change` command names. Run: cd packages/web && bun test --isolate components/changes/__tests__/changeFind.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";

const { mountSurface } = installDom("https://app.test/conversation/x");
(globalThis as any).NodeFilter ??= (window as any).NodeFilter;
(window as any).HTMLElement.prototype.scrollIntoView = () => {};
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();

const React = await import("react");
const { act } = React as any;
const { MemoryRouter } = await import("react-router");
const { Command } = await import("cmdk");
const { useInboxStore } = await import("../../../store/inboxStore");
const { GALLERY_CHANGES: C, GALLERY_CHANGE_TASKS } = await import("../../../lib/renderGalleryChanges");
const { renderGalleryRecords } = await import("../../../lib/renderGallery");
const { matchChanges } = await import("../../../lib/changes/searchChanges");
const { readCastChange } = await import("../../../lib/changes/castChange");
const { paletteActions, paletteItemScore, paletteObjectPath } = await import("../../../lib/paletteActions");
const { resolveVisit, visitObjectLabel } = await import("../../../lib/recentVisits");
const { describeUndoObject } = await import("../../../lib/undoHistory");
const { extractCastBodyParts } = await import("../../castCommand");
const { useObjectSearch } = await import("../../../hooks/useObjectSearch");
const { FoundChangeState, PaletteChanges } = await import("../PaletteChanges");
const { holdLiveCodeChange } = await import("../../../lib/changes/liveReads");
const { useChangeSearch } = await import("../../../hooks/useChangeSearch");
const { changeOfPath } = await import("../../../lib/changes/reference");
const { LinkMenuHost } = await import("../../LinkMenuHost");

const WS = `team:${TEAM_ID}`;
const records = renderGalleryRecords(Date.now(), VIEWER_ID, WS) as Record<string, any[]>;
const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [r._id, r]));
const rowOf = (short: string) => records.codeChanges.find((r) => r.short_id === short);
const withCode = { ...rowOf(C.landing), branch: "codecast/one-press-invite", pr_number: 4821, repository: "acme/app" };

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ codeChanges: { ...byId(records.codeChanges), [withCode._id]: withCode }, codeChangeDetails: byId(records.codeChangeDetails), tasks: byId(records.tasks.map((t) => ({ ...t, team_id: TEAM_ID, source: "human" }))), mentionIndex: null } as any);
});
let page: Awaited<ReturnType<typeof mountSurface>> | null = null;
const show = async (node: React.ReactNode) => (page = await mountSurface(<MemoryRouter initialEntries={["/conversation/x"]}>{node}</MemoryRouter>));
afterEach(async () => { await page?.unmount(); page = null; document.body.innerHTML = ""; });

const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const found = async (query: string, settle = 0) => {
  let groups: any[] = [];
  const Probe = () => { groups = useObjectSearch(query, { cap: 20 }); return null; };
  await show(<Probe />);
  if (settle) { await wait(settle); await wait(60); }
  await page!.unmount(); page = null;
  return Object.fromEntries(groups.map((g) => [g.kind, g.hits.map((h: any) => h.entity.short_id)])) as Record<string, string[]>;
};
const palette = (query: string, onOpen: (p: string) => void = () => {}) => show(
  <Command filter={paletteItemScore}><Command.Input value={query} /><Command.List><PaletteChanges query={query} groupClass="" itemClass="" onOpen={onOpen} /></Command.List></Command>,
);

test("a change is found by its title, its id, its branch and its pull request, and by nothing else", () => {
  const rows = Object.values(useInboxStore.getState().codeChanges as any) as any[];
  const ids = (q: string) => matchChanges(rows, q, 50).map((c) => c.short_id);
  expect(ids(withCode.title.slice(0, 14).toLowerCase())).toContain(C.landing);
  expect(ids(C.landing)[0]).toBe(C.landing);
  expect(ids("one-press-invite")).toEqual([C.landing]);
  expect(ids("#4821")).toEqual([C.landing]);
  expect(ids("acme/app#4821")).toEqual([C.landing]);
  expect(ids("nothing is called this")).toEqual([]);
  expect(matchChanges(rows, "the", 2).length).toBeLessThanOrEqual(2);
  // A reserved id is no change yet: it names nothing a person could look for.
  expect(matchChanges([{ ...withCode, started_at: undefined }] as any, "#4821", 5)).toEqual([]);
});

test("the search page lists changes as their own kind, and a carrier task as the change it carried", async () => {
  const carrier = records.tasks.find((t) => t.short_id === GALLERY_CHANGE_TASKS.carrier);
  const hits = await found(carrier.title);
  expect(hits.change).toEqual([C.checking]);
  expect(hits.task).toBeUndefined();
  expect((await found(GALLERY_CHANGE_TASKS.carrier)).change).toEqual([C.checking]);
  expect((await found(GALLERY_CHANGE_TASKS.forTask)).task).toEqual([GALLERY_CHANGE_TASKS.forTask]);
});

test("a whole chg-N this window does not hold is asked for; a server without the function finds nothing", async () => {
  const old = { ...withCode, _id: "oldchange", short_id: "chg-12", title: "An older change" };
  expect((await found("chg-12")).change).toBeUndefined();
  answers["codeChanges:get"] = old;
  expect((await found("chg-12", 400)).change).toEqual(["chg-12"]);
});

test("a chg-N typed a digit at a time asks for the one it ends as", async () => {
  const asked = new Set<string>();
  const old = { ...withCode, _id: "oldchange", short_id: "chg-1361", title: "An older change" };
  answers["codeChanges:get"] = (args: { ref: string }) => { asked.add(args.ref); return args.ref === "chg-1361" ? old : null; };
  let type: (q: string) => void = () => {};
  let hits: string[] = [];
  const Box = () => {
    const [q, setQ] = React.useState("");
    type = setQ;
    hits = useChangeSearch(q, 5).map((c) => c.short_id);
    return null;
  };
  await show(<Box />);
  for (const q of ["chg", "chg-", "chg-1", "chg-13", "chg-136", "chg-1361"]) await act(async () => { type(q); await new Promise((r) => setTimeout(r, 30)); });
  // Each act draws what fell due in it: the typing settling, then the answer landing.
  await wait(400); await wait(60);
  expect([...asked]).toEqual(["chg-1361"]);
  expect(hits).toEqual(["chg-1361"]);
});

test("a carrier stays a hit until this window can find its change, and then its old title finds that", async () => {
  const carrier = records.tasks.find((t) => t.short_id === GALLERY_CHANGE_TASKS.carrier);
  const changes = useInboxStore.getState().codeChanges as any;
  const { [carrier.carrier_of]: change, ...rest } = changes;
  // The server lacks the function, or refuses: nothing answers.
  useInboxStore.setState({ codeChanges: rest } as any);
  expect((await found(GALLERY_CHANGE_TASKS.carrier)).task).toEqual([GALLERY_CHANGE_TASKS.carrier]);
  expect((await found(carrier.title)).task).toEqual([GALLERY_CHANGE_TASKS.carrier]);
  // Held under a title of its own.
  useInboxStore.setState({ codeChanges: { ...rest, [change._id]: { ...change, title: "Named by its writer" } } } as any);
  const hits = await found(carrier.title);
  expect([hits.task, hits.change]).toEqual([undefined, [C.checking]] as any);
});

test("Cmd+K lists a change with where it stands, opens it, and keeps its row for a branch typed whole", async () => {
  const opened: string[] = [];
  await palette("one-press-invite", (p) => opened.push(p));
  const items = [...page!.container.querySelectorAll("[cmdk-item]")] as HTMLElement[];
  expect(items.map((i) => i.dataset.paletteShortId)).toEqual([C.landing]);
  expect(items[0].dataset.paletteType).toBe("change");
  // What matched is on the row, and an open change nothing keeps read says nothing of where it stands: the store's copy
  // of its run is as old as the page that asked.
  expect(items[0].querySelector("[data-matched-by]")!.textContent).toBe(withCode.branch);
  expect(items[0].querySelector("[data-change-segment]")).toBeNull();
  let release = () => {};
  await act(async () => { release = holdLiveCodeChange(withCode._id); });
  expect(items[0].querySelector("[data-change-segment]")!.getAttribute("data-change-segment")).toBe("land");
  await act(async () => release());
  expect(items[0].querySelector("[data-change-segment]")).toBeNull();
  await act(async () => { items[0].click(); });
  expect(opened).toEqual([`/changes/${C.landing}`]);
  await page!.unmount();
  // One the window has read only the list row of says nothing about where it is.
  await palette(C.unread);
  const unread = page!.container.querySelector("[cmdk-item]") as HTMLElement;
  expect(unread.dataset.paletteShortId).toBe(C.unread);
  expect(unread.querySelector("[data-change-segment]")).toBeNull();
  await page!.unmount();
  // By its pull request, and by the task it was: each says which of its names was typed.
  for (const [q, said] of [["#4821", "#4821"], [GALLERY_CHANGE_TASKS.carrier, GALLERY_CHANGE_TASKS.carrier]]) {
    await palette(q);
    expect(page!.container.querySelector("[data-matched-by]")!.textContent, q).toBe(said);
    await page!.unmount();
  }
  await palette("");
  expect(page!.container.querySelector("[cmdk-item]")).toBeNull();
});

test("a found row says how a change ended from its record alone, and never that it is unknown", async () => {
  useInboxStore.setState({ codeChangeDetails: {} } as any);
  const said = async (short: string) => {
    const row = rowOf(short);
    await show(<FoundChangeState id={row._id} />);
    const end = page!.container.querySelector("[data-change-end]");
    expect(page!.container.querySelector("[data-change-segment]"), short).toBeNull();
    await page!.unmount(); page = null;
    return end && [end.getAttribute("data-change-end"), end.getAttribute("data-tone"), end.querySelector("svg")!.getAttribute("class")!.match(/lucide-([\w-]+)/)![1]];
  };
  for (const key of ["reach_live", "reach_failed", "reach_going_out", "landed", "live"] as const) expect(await said(C[key]), key).toEqual(["on main", "muted", "git-merge"]);
  expect((await said(C.reverted))!.slice(0, 2)).toEqual(["reverted", "orange"]);
  expect((await said(C.dropped))!.slice(0, 2)).toEqual(["dropped", "dim"]);
  for (const key of ["checking", "gate", "needs_review"] as const) expect(await said(C[key]), key).toBeNull();
});

test("a change the palette is drilled into opens its page and copies its link", () => {
  expect(paletteObjectPath("change", withCode)).toBe(`/changes/${C.landing}`);
  const verbs = paletteActions("change", [withCode]).map((a) => a.id);
  expect(verbs).toEqual(paletteActions("role", [{ _id: "r", short_id: "or-1" }]).map((a) => a.id));
  expect(verbs.length).toBeGreaterThan(0);
});

test("a right-click on any link to a change offers its id and its branch; any other link does not", async () => {
  await show(<><a id="chg" href={`/changes/${C.landing}`}>x</a><a id="bare" href={`/changes/${C.checking}`}>x</a><a id="task" href="/tasks/1">x</a><LinkMenuHost /></>);
  const menu = async (id: string) => {
    await act(async () => { document.getElementById(id)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await page!.waitFor(() => !!document.querySelector("[role=menuitem]"));
    const said = [...document.querySelectorAll("[role=menuitem]")].map((i) => i.textContent);
    await act(async () => { document.querySelector("[role=menu]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    return said;
  };
  const change = await menu("chg");
  expect(change).toContain("Copy ID");
  expect(change).toContain("Copy branch name");
  const task = await menu("task");
  expect(task).toContain("Copy link");
  expect(task).not.toContain("Copy ID");
  expect([changeOfPath("/changes/chg-7?run=1"), changeOfPath("/changes/CHG-7"), changeOfPath("/changes"), changeOfPath("/changes/2026-12-01")]).toEqual(["chg-7", "chg-7", null, null]);
});

test("a visit and an undone edit both name the change by its title now", () => {
  const state = useInboxStore.getState();
  const visit = resolveVisit(state, { kind: "page", key: `page:/changes/${C.landing}`, path: `/changes/${C.landing}`, ts: 1, label: "Changes" } as any);
  expect([visit!.objectType, visit!.title, visitObjectLabel(visit!.objectType)]).toEqual(["change", withCode.title, "Change"]);
  const undone = resolveVisit(state, describeUndoObject(state, "codeChanges", withCode._id)!);
  expect([undone!.objectType, undone!.title, undone!.path]).toEqual(["change", withCode.title, `/changes/${C.landing}`]);
  // Every change's list is no change.
  expect(resolveVisit(state, { kind: "page", key: "page:/changes", path: "/changes", ts: 1 } as any)!.objectType).toBe("page");
});

test("what a cast change command names, and the words it wrote", () => {
  const read = (sub: string, args: string, out = "", failed = false) => readCastChange(sub, args, out, failed);
  expect(read("create", `"Wrap long ids" --task ct-9`, "Created chg-7: Wrap long ids")).toMatchObject({ changes: ["chg-7"], task: "ct-9", title: "Wrap long ids", listed: null });
  // Options come anywhere, and `--flag=value` is one word.
  expect(read("create", `--task ct-9 --summary "Why" "Wrap long ids"`, "error: no", true)).toMatchObject({ changes: [], task: "ct-9", title: "Wrap long ids", wrote: [{ text: "Why" }] });
  // A refused create made nothing, whatever its error names.
  expect(read("create", `"Wrap long ids"`, "error: Created chg-7 already", true).changes).toEqual([]);
  expect(read("ls", "--open", "chg-7  Wrap long ids\n    Checking\nchg-8  Next to chg-7").listed).toBe(2);
  expect(read("link", "chg-7 --task ct-9")).toMatchObject({ changes: ["chg-7"], task: "ct-9", untasked: false, title: null });
  expect(read("link", "--no-task chg-7")).toMatchObject({ changes: ["chg-7"], task: null, untasked: true });
  expect(read("link", "chg-7 --branch=fix/ids --pr 12 --repo acme/app")).toMatchObject({ branch: "fix/ids", pr: 12, repository: "acme/app" });
  expect(read("show", "$ID").changes).toEqual([]);
  const body = (sub: string, args: string) => extractCastBodyParts("change", sub, args).map((p: any) => p.text ?? p.body);
  for (const args of [`chg-7 "It retries once."`, `chg-7 -t blocker "It retries once."`, `-t blocker chg-7 "It retries once."`, `--type=blocker chg-7 "It retries once."`, "chg-7 - <<'EOF'\nIt retries once.\nEOF"]) expect(body("note", args), args).toEqual(["It retries once."]);
  expect(extractCastBodyParts("change", "note", `chg-7 "x" -t blocker`)).toEqual([{ text: "x", label: "blocker" }]);
  expect(body("drop", "chg-7 --note=dup")).toEqual(["dup"]);
  expect(body("edit", `--title "A" chg-7`)).toEqual(["A"]);
  // What a pipe or the shell worked out is not in the command.
  expect([body("edit", "chg-7 --summary -"), body("note", `chg-7 "$(cat f)"`)]).toEqual([[], []]);
  expect(body("drop", `chg-7 --note "One box finds both."`)).toEqual(["One box finds both."]);
});
