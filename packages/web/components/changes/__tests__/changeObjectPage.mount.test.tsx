// /changes/chg-N in every state a change can be in (docs/architecture/changes.md CH12), mounted over the real store with
// answers shaped as `codeChanges.get` sends them: where it stands and the one thing to do, the card that waits on the
// reader, the track and what each stage opens to, the code, the edits in place, the reply, and a Drop through its review.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/changeObjectPage.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describeFailures, fixtureId, installDom, installMissingBackend, seedViewer, VIEWER_ID } from "../../../test-helpers/missingBackend";
import { asked, at, BASE, card, DEC, deploy, ended, file, gate, heldRun, landed, pull, reach, SES, session, SHA, STATES, target, theAsk, writer, WS } from "../../../test-helpers/changeStates";
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/changes/chg-1");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
const { getFunctionName } = await import("convex/server");
const actions: Array<{ name: string; args: any }> = [];
const toasts: string[] = [];
const sonner = { ...(await import("sonner")) };
mock.module("sonner", () => ({ ...sonner, toast: Object.assign(() => "", sonner.toast, { error: (words: string) => (toasts.push(words), "") }) }));
let actionAnswer: unknown;
const backend = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...backend, useAction: (ref: any) => async (args: any) => (actions.push({ name: getFunctionName(ref), args }), actionAnswer) }));
/** Names the queries still being read, for a cold load. */
const reading = new Set<string>();
const read = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({
  ...read,
  useQueryNoThrow: (ref: any, args: any, opts: any) => {
    const answer = read.useQueryNoThrow(ref, args, opts);
    return reading.has(getFunctionName(ref)) ? { ...answer, data: undefined, error: null } : answer;
  },
}));
afterAll(() => { mock.module("sonner", () => sonner); mock.module("convex/react", () => backend); mock.module("../../../hooks/useQueryNoThrow", () => read); });
await seedViewer();

const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { default: ChangeObjectPage } = await import("../ChangeObjectPage");
type Detail = Parameters<typeof changeAnswer>[1];

const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const st = () => useInboxStore.getState() as any;
const real = { ...st() };
const acted: Array<[string, ...unknown[]]> = [];
const spy = (name: string, answer?: unknown) => set({ [name]: async (...args: unknown[]) => (acted.push([name, ...args]), answer) });

let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
beforeEach(() => {
  acted.length = 0; actions.length = 0; toasts.length = 0; actionAnswer = undefined; reading.clear();
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, decisionDetails: {}, sessionDecisions: {}, sessions: {}, deployTargets: {}, teamDeploys: {}, commits: {}, repoCompares: {}, pullRequestDetails: {}, ...Object.fromEntries(["updateCodeChange", "linkCodeChangeTask", "dropCodeChange", "stopLineRun", "sendMessage", "openPalette"].map((k) => [k, real[k]])) });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

const show = async (id = "chg-1") => {
  mounted = await mountSurface(<MemoryRouter><ChangeObjectPage id={id} /></MemoryRouter>);
  if (mounted.caught.length || mounted.uncaught.length) throw new Error(describeFailures(mounted));
  return mounted;
};
/** The page of one change, as the server answers for it. */
const page = (over: Detail = {}) => {
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped", ...over });
  return show();
};
const q = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const all = (sel: string) => [...document.querySelectorAll<HTMLElement>(sel)];
const click = (el: Element | null) => act(async () => { if (!el) throw new Error("nothing to press"); (el as HTMLElement).click(); await new Promise((r) => setTimeout(r, 5)); });
const type = (el: Element | null, value: string) => act(async () => {
  const proto = Object.getPrototypeOf(el);
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el!.dispatchEvent(new window.Event("input", { bubbles: true }));
});
const key = (el: Element | null, k: string, more: KeyboardEventInit = {}) => act(async () => { el!.dispatchEvent(new window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...more })); await new Promise((r) => setTimeout(r, 5)); });
const now = () => { const el = q("[data-change-now]"); return el ? `${el.dataset.changeNow} (${el.dataset.tone})` : null; };
const open = () => q("[data-change-stages]")?.dataset.changeStages ?? null;
const act1 = () => q("[data-change-act]")?.dataset.changeAct ?? null;
const states = () => all(".cho-stage").map((b) => b.dataset.state).join(" ");
const stage = (id: string) => q(`.cho-stage[data-stage="${id}"]`);

/** What every state must hold, whatever it is: one kind, one title, five stages with the now marked once, and no more than one open. */
function sound() {
  expect(q("[data-change-page]")!.textContent).toContain("Change");
  expect(q("[data-change-id]")!.textContent).toBe("chg-1");
  expect(all("h1")).toHaveLength(1);
  expect(all(".cho-stage").map((b) => b.dataset.stage)).toEqual(["work", "check", "land", "deploy", "live"]);
  expect(all('.cho-stage[aria-current="step"]')).toHaveLength(1);
  expect(all("[data-change-stage-detail]").length).toBeLessThanOrEqual(1);
  expect(all("[data-change-act]").length).toBeLessThanOrEqual(1);
  // A stage with something to open is a press; any other is a cell, and never one that opens to nothing.
  for (const b of all(".cho-stage")) expect([b.tagName, b.getAttribute("aria-expanded")]).toEqual(b.dataset.press === undefined ? ["DIV", null] : ["BUTTON", String(open() === b.dataset.stage)]);
  // Every button in the head wears the page's own face: the run card's reads tokens this page has none of.
  expect(all(".cho-act .sj-act, .cho-act .sj-btn")).toHaveLength(0);
  // The attempt is one press away, never two.
  const runs = all('a[href^="/workflows/runs/"]').map((a) => a.getAttribute("href"));
  expect(new Set(runs).size).toBe(runs.length);
  // No empty section: what is drawn says something.
  for (const s of all(".cho-section, .cho-panel")) expect(s.textContent!.trim()).not.toBe("");
}

for (const [name, s] of Object.entries(STATES)) {
  test(name, async () => {
    const m = await page(s.over);
    expect(now()).toBe(s.now);
    expect(open()).toBe(s.open);
    if (s.act !== undefined) expect(act1()).toBe(s.act);
    for (const words of s.says ?? []) expect(m.text()).toContain(words);
    for (const words of s.never ?? []) expect(m.text()).not.toContain(words);
    sound();
    for (const id of ["work", "check", "land", "deploy", "live"]) {
      if (stage(id)!.dataset.press === undefined) continue;
      if (open() !== id) await click(stage(id));
      expect([id, !!q(`[data-change-stage-detail="${id}"]`)!.textContent!.trim()]).toEqual([id, true]);
    }
    // A landed or closed change has nothing to drop.
    expect(!!q("[data-change-drop]")).toBe(!s.over!.landed_at && !s.over!.closed_at);
  });
}

// ── what waits on the reader ─────────────────────────────────────────────────

test("a card that is the reader's leads the page, whole and answerable", async () => {
  set({ sessionDecisions: { [DEC]: card() }, decisionDetails: { [DEC]: { _id: DEC, decision: card() } } });
  await page({ runs: [at("gate", gate)], decision: card() as any });
  expect(now()).toBe("your call (blue)");
  sound();
  const waits = q("[data-change-waits]")!;
  expect(waits.textContent).toContain("Ship the new stop reasons?");
  expect(all("[data-change-waits] button").map((b) => b.textContent).join(" ")).toMatch(/Ship.*No/);
  // Before what it is, and only once on the page.
  expect(waits.compareDocumentPosition(q("[data-change-about]")!) & 4).toBe(4);
  expect(all("[data-run-gate]")).toHaveLength(1);
  expect(act1()).toBeNull();
});

test("someone else's card sits in Land, the stage it holds", async () => {
  const other = card({ asked_user_ids: ["someone"] });
  set({ decisionDetails: { [DEC]: { _id: DEC, decision: other } } });
  await page({ runs: [at("gate", gate)], decision: other as any });
  expect(now()).toBe("someone's call (muted)");
  expect(q("[data-change-waits]")).toBeNull();
  // One line that opens the card: its answers are not this reader's to give.
  const row = q('[data-change-stage-detail="land"] [data-change-card]')!;
  expect(row.textContent).toContain("Ship the new stop reasons?");
  expect(row.querySelector("a")!.getAttribute("href")).toBe("/decisions/sd-9");
  expect(row.querySelectorAll("button, textarea")).toHaveLength(0);
  expect(q("[data-run-gate]")).toBeNull();
});

test("an answered card folds into Land, behind a press", async () => {
  set({ decisionDetails: { [DEC]: { _id: DEC, decision: card({ status: "answered" }) } } });
  await page({ ...landed, reach: reach("live"), runs: [at("land", { status: "completed", gate_decision_id: DEC, gate_decision_status: "answered" })] });
  expect(q("[data-run-gate]")).toBeNull();
  await click(stage("land"));
  await click(q("[data-change-settled-card] button"));
  expect(q("[data-run-gate]")).not.toBeNull();
});

// ── the now's one action ─────────────────────────────────────────────────────

test("a stop that names its station goes on from there, for the person whose run it is; anyone else opens the attempt", async () => {
  const cut = (user_id: string) => ended("Stopped: the station was cut off", { stop_station: "ci", user_id });
  const mine = await page({ runs: [cut(VIEWER_ID)] });
  expect(now()).toBe("stopped (red)");
  expect(q(".cho-act [data-journey-resume]")!.textContent).toMatch(/^Resume at /);
  // One press opens its review; nothing is resumed yet.
  await click(q("[data-journey-resume]"));
  expect(q("[data-switch-review]")).not.toBeNull();
  await mine.unmount();
  await page({ runs: [cut("someone")] });
  expect(q("[data-journey-resume]")).toBeNull();
  expect(act1()).toBe("attempt");
});

test("a run its person stopped is shipped again through the same flow, once its own row is read", async () => {
  const run = ended("Cancelled by user", { workflow_name: "change" });
  set({ workflowRuns: { r1: { ...run, workspace: WS } } });
  await page({ runs: [run], writer: session });
  expect(q(".cho-act")!.textContent).toMatch(/Ship again/);
  expect(act1()).toBeNull();
});

// ── the track ────────────────────────────────────────────────────────────────

test("each stage is one press that opens under it, one at a time, and closes on a second", async () => {
  await page({ ...landed, reach: reach("live"), runs: [at("land", { status: "completed" })] });
  expect(open()).toBe("");
  await click(stage("check"));
  expect([open(), stage("check")!.getAttribute("aria-expanded")]).toEqual(["check", "true"]);
  expect(document.getElementById(stage("check")!.getAttribute("aria-controls")!)!.dataset.changeStageDetail).toBe("check");
  await click(stage("live"));
  expect(open()).toBe("live");
  expect(q("[data-change-live]")!.textContent).toContain("ddddddd");
  await click(stage("live"));
  expect(open()).toBe("");
  expect(q("[data-change-stage-detail]")).toBeNull();
});

test("a pull request sent back says who asked for changes and what they asked", async () => {
  await page({ pr_number: 12, pr: pull({ review_decision: "changes_requested", reviews: [{ _id: "v1", by: "priya-gh", state: "changes_requested", text: "Name the unit", url: "https://github.com/x/1", at: CHANGE_NOW - 9e6 }, { _id: "v2", by: "sam-gh", state: "approved", at: CHANGE_NOW - 6e6 }] }), runs: [] });
  expect(open()).toBe("check");
  expect(all("[data-change-review]").map((r) => r.dataset.changeReview)).toEqual(["changes_requested", "approved"]);
  const first = q('[data-change-review="changes_requested"]')!;
  expect(first.textContent).toContain("Changes askedpriya-gh");
  expect(first.textContent).toContain("Name the unit");
  expect(first.querySelector("a")!.getAttribute("href")).toBe("https://github.com/x/1");
  expect(q('[data-change-review="approved"]')!.textContent).toContain("Approvedsam-gh");
});

test("Check holds the attempts, the checks, the findings and the notes that belong to it", async () => {
  const m = await page({
    pr_number: 12, pr: pull({ checks: [{ name: "unit", status: "completed", conclusion: "failure" }, { name: "lint", status: "completed", conclusion: "success" }] }),
    runs: [checkingRun("r2", { created_at: CHANGE_NOW }), ended("Stopped: CI failed", { _id: "r1" }), { private: true, live: false }],
    findings: [{ _id: "f1", content: "The count is off by one", file_path: "src/stop.ts", line_number: 4, severity: "high", resolved: false, created_at: CHANGE_NOW }, { _id: "f2", content: "Name it plainly", resolved: true, disposition: "fixed", created_at: CHANGE_NOW + 1 }],
    notes: [{ _id: "n1", kind: "review", text: "Reads well now", created_at: CHANGE_NOW, author: null, session }, { _id: "n2", kind: "blocker", text: "Waiting on a key", created_at: CHANGE_NOW - 9e6, author: null, session: { private: true } }],
  });
  expect(open()).toBe("check");
  expect(q('[data-change-checks="failed"]')!.textContent).toContain("1 failed · 1 passed of 2");
  expect(q("[data-change-checks]")!.textContent).not.toContain("NaN");
  // The open finding first; its place opens the file at that line.
  expect(all("[data-change-finding]").map((f) => f.dataset.changeFinding)).toEqual(["open", "fixed"]);
  expect(q("[data-change-finding] a")!.getAttribute("href")).toMatch(/stop\.ts#L4$/);
  expect(q("[data-change-older]")!.textContent).toContain("Other attempts");
  expect(q('[data-change-unseen-run="ended"]')).not.toBeNull();
  expect(q("[data-change-attempt]")!.getAttribute("href")).toBe("/workflows/runs/r2");
  expect(m.text()).toContain("Reads well now");
  expect(m.text()).not.toContain("Waiting on a key");
  await click(stage("work"));
  expect(q('[data-note-kind="blocker"]')!.textContent).toContain("Private session");
  sound();
});

test("a target that went back says which version it runs", async () => {
  await page({ ...landed, reach: reach("rolled_back", { now: deploy(2, "live", BASE) }) });
  expect([now(), open()]).toEqual(["rolled back (orange)", "live"]);
  expect(q("[data-change-live]")!.textContent).toContain("back onbbbbbbb");
});

// ── the code ─────────────────────────────────────────────────────────────────

test("a pull request's files, each opening to its diff in place", async () => {
  const id = fixtureId("prone");
  set({ pullRequestDetails: { [id]: { _id: id, files: [file("src/stop.ts"), file("src/words.ts", { patch: undefined })] } } });
  await page({ pr_number: 12, pr: pull() });
  const code = q("[data-change-code]")!;
  expect(code.textContent).toContain("2 files");
  expect(code.textContent).toContain("+4");
  const rows = all("[data-change-code] button[aria-expanded]");
  expect(rows.map((r) => r.getAttribute("aria-expanded"))).toEqual(["false", "false"]);
  await click(rows[1]!);
  expect(q("[data-no-patch]")!.textContent).toBe("No diff to show");
});

test("code this reader may not have says so, with its commits as links", async () => {
  answers["repos:canBrowse"] = false;
  await page({ ...landed, reach: reach("live") });
  expect(q("[data-change-code]")!.textContent).toContain("You can't read this");
  expect(q("[data-change-code-commits] a")!.getAttribute("href")).toContain(SHA);
});

test("a pass draws its parts, and a session the reader may not see has no files and no count", async () => {
  const id = fixtureId("prone");
  set({ pullRequestDetails: { [id]: { _id: id, files: [file("src/stop.ts"), file("src/secret.ts")] } } });
  const m = await page({ checkout_key: "dev:/w/app", pr_number: 12, pr: pull(), summary: "One of several", writers: [writer({ commit_subject: "Say why it stopped" }), { private: true }] });
  expect(q('[data-change-about="parts"]')!.textContent).toContain("Say why it stopped");
  expect(m.text()).not.toContain("One of several");
  expect(q('[data-change-part="unseen"]')!.textContent).toBe("Private session");
  expect(all("[data-change-group]").map((g) => g.dataset.changeGroup)).toEqual([SES, "unseen"]);
  expect(m.text()).toContain("src/stop.ts");
  expect(m.text()).not.toContain("secret");
  expect(q("[data-change-code] .cho-h")!.textContent).toBe("Code");
});

// ── what a person does to it ─────────────────────────────────────────────────

test("the title is edited where it stands: Return saves, Escape puts it back, and the same words send nothing", async () => {
  spy("updateCodeChange");
  await page();
  const edit = () => click(q('[data-change-edit="Edit the title"]'));
  await edit();
  await type(q("[data-change-editing]"), "Say why, plainly");
  await key(q("[data-change-editing]"), "Escape");
  expect(q("[data-change-title]")!.textContent).toBe("Say why it stopped");
  await edit();
  await key(q("[data-change-editing]"), "Enter");
  expect(acted).toEqual([]);
  await edit();
  await type(q("[data-change-editing]"), "Say why, plainly");
  await key(q("[data-change-editing]"), "Enter");
  expect(acted).toEqual([["updateCodeChange", "chg-1", { title: "Say why, plainly" }]]);
  expect(q("[data-change-editing]")).toBeNull();
});

test("a change with no summary offers one, and Return alone is a new line in it", async () => {
  spy("updateCodeChange");
  await page();
  await click(q('[data-change-edit="Add a summary"]'));
  await type(q("[data-change-editing]"), "It names the cause.");
  await key(q("[data-change-editing]"), "Enter");
  expect(acted).toEqual([]);
  await key(q("[data-change-editing]"), "Enter", { metaKey: true });
  expect(acted).toEqual([["updateCodeChange", "chg-1", { summary: "It names the cause." }]]);
});

test("the task it is for is one row, and a press names another or none", async () => {
  spy("linkCodeChangeTask");
  let asked: any;
  set({ openPalette: (o: any) => { asked = o; } });
  const task = { _id: fixtureId("tskone"), short_id: "ct-7", title: "Stops say why", status: "in_progress" };
  await page({ task_id: task._id, task });
  expect(q("[data-change-task] a")!.getAttribute("href")).toBe("/tasks/ct-7");
  await click(q("[data-change-task-edit]"));
  expect([asked.pick.kinds, asked.pick.exclude]).toEqual([["task"], [task._id]]);
  await act(async () => { asked.pick.onPick({ kind: "extra", key: "none" }); });
  await act(async () => { asked.pick.onPick({ kind: "task", id: "other", label: "Another" }); });
  expect(acted).toEqual([["linkCodeChangeTask", "chg-1", null], ["linkCodeChangeTask", "chg-1", "other"]]);
});

test("the reply goes to the session shipping it and names the change", async () => {
  const sent: any[] = [];
  set({ addOptimisticMessage: () => "m1", sendMessage: (...a: any[]) => { sent.push(a); } });
  await page({ writer: session });
  const box = q("[data-change-reply] textarea");
  expect(box!.getAttribute("aria-label")).toBe("Message its session, Fix the stop");
  expect(box!.getAttribute("placeholder")).toBe("Message its session");
  await type(box, "Hold this one");
  await key(box, "Enter", { shiftKey: true });
  expect(sent).toHaveLength(0);
  await key(box, "Enter");
  expect(sent).toHaveLength(1);
  expect(sent[0].slice(0, 2)).toEqual([SES, "@[Say why it stopped chg-1]\n\nHold this one"]);
  expect((box as HTMLTextAreaElement).value).toBe("");
});

test("with no session the reader may see, there is no reply box", async () => {
  await page({ writer: { private: true } });
  expect(q("[data-change-reply]")).toBeNull();
});

const drop = async (over: Detail) => { spy("dropCodeChange", { pull_request: over!.pr ? { repository: "acme/app", number: 12 } : null }); spy("stopLineRun", { ok: true }); await page(over); await click(q("[data-change-drop]")); };
const confirm = () => click(q("[data-switch-confirm]"));

test("Drop is never one press: its review says what goes and that it is final, then the change closes and its pull request with it", async () => {
  await drop({ pr_number: 12, pr: pull(), branch: "say-why", runs: [checkingRun("r1")] });
  expect(acted).toEqual([]);
  const said = q("[data-switch-review]")!.textContent!;
  for (const words of ["Drop chg-1", "the run going now", "acme/app#12", "Its branch and commits", "Cannot be undone", "No later change can use the branch name say-why"]) expect(said).toContain(words);
  expect(q<HTMLInputElement>("[data-change-drop-pull]")!.checked).toBe(true);
  await confirm();
  expect(acted).toEqual([["dropCodeChange", "chg-1"]]);
  expect(actions).toEqual([{ name: "prCli:close", args: { repository: "acme/app", number: 12 } }]);
});

test("unticked, the change is dropped and its pull request really stays open", async () => {
  await drop({ pr_number: 12, pr: pull(), runs: [checkingRun("r1")] });
  await click(q("[data-change-drop-pull]"));
  expect(q("[data-switch-review]")!.textContent).toContain("acme/app#12, still open");
  await confirm();
  expect(acted).toEqual([["dropCodeChange", "chg-1"]]);
  expect(actions).toEqual([]);
});

test("GitHub refusing the close is said, and the change is dropped all the same", async () => {
  actionAnswer = { error: "Not allowed" };
  await drop({ pr_number: 12, pr: pull() });
  await confirm();
  expect(acted).toEqual([["dropCodeChange", "chg-1"]]);
  expect(actions).toHaveLength(1);
  expect(toasts).toEqual(["chg-1 is dropped, and #12 is still open: Not allowed"]);
});

test("a change with no pull request drops without the choice", async () => {
  await drop({});
  expect(q("[data-change-drop-pull]")).toBeNull();
  // Nothing says which branch it was on, so no name is said to be used up.
  expect(q("[data-switch-review]")!.textContent).not.toContain("No later change");
  await confirm();
  expect(acted).toEqual([["dropCodeChange", "chg-1"]]);
  expect(actions).toEqual([]);
});

// ── no change to draw ────────────────────────────────────────────────────────

test("a change that is not there and one the reader may not see are the same page", async () => {
  answers["codeChanges:get"] = null;
  const m = await show();
  expect(m.text()).toContain("No change chg-1 you can see");
  expect(all('a[href="/changes"]').length).toBeGreaterThan(0);
  expect(q("[data-change-object]")).toBeNull();
});

test("a cold load holds the page's shape and says nothing it does not know", async () => {
  reading.add("codeChanges:get");
  const m = await show();
  expect(q("[data-change-id]")!.textContent).toBe("chg-1");
  expect(m.text()).not.toMatch(/didn't load|No change/);
  expect(q("[data-change-object]")).toBeNull();
});

test("a change the list already holds paints before its own read answers", async () => {
  const row = changeRow(1, { workspace: WS, title: "Say why it stopped" });
  set({ codeChanges: { [row._id]: row } });
  reading.add("codeChanges:get");
  await show();
  expect(q("[data-change-title]")!.textContent).toBe("Say why it stopped");
  expect(q("[data-change-drop]")).toBeNull();
  expect(q("[data-change-code]")).toBeNull();
});

test("a server without these functions: the held record stays, the rest is said to be missing, and a try again reads anew", async () => {
  const row = changeRow(1, { workspace: WS, title: "Say why it stopped" });
  set({ codeChanges: { [row._id]: row } });
  const m = await show();
  expect(q("[data-change-title]")!.textContent).toBe("Say why it stopped");
  expect(m.text()).toContain("The rest of this change didn't load");
  await m.unmount();
  set({ codeChanges: {} });
  const none = await show();
  expect(none.text()).toContain("This change didn't load");
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped" });
  await click(all("button").find((b) => b.textContent === "Try again")!);
  expect(q("[data-change-title]")!.textContent).toBe("Say why it stopped");
});

// ── the cases two reviewers found ────────────────────────────────────────────

test("a session that asks this reader: its card leads the page though the change's own record names none", async () => {
  set({ sessionDecisions: { [DEC]: theAsk() } });
  await page({ runs: [at("ci", asked)], writer: session, decision: null });
  expect(now()).toBe("asks you (blue)");
  sound();
  const waits = q("[data-change-waits]")!;
  expect(waits.textContent).toContain("Keep the old words?");
  expect(all("[data-change-waits] button").map((b) => b.textContent).join(" ")).toMatch(/Keep.*Replace/);
  expect(act1()).toBeNull();
});

test("the answers on that card reach the store", async () => {
  set({ sessionDecisions: { [DEC]: theAsk() }, adoptDecision: () => {}, answerDecision: (id: string, input: any) => { acted.push(["answer", id, input.index]); } });
  await page({ runs: [at("ci", asked)], writer: session });
  await click(all("[data-change-waits] button").find((b) => /Replace/.test(b.textContent!))!);
  set({ adoptDecision: real.adoptDecision, answerDecision: real.answerDecision });
  expect(acted).toEqual([["answer", DEC, 1]]);
});

test("a session that asks someone else: their card sits in the stage it holds", async () => {
  set({ sessionDecisions: { [DEC]: theAsk({ asked_user_ids: ["someone"], user_id: "someone" }) } });
  await page({ runs: [at("ci", asked)], writer: session });
  expect(now()).toBe("asks a person (muted)");
  expect(q("[data-change-waits]")).toBeNull();
  expect(q('[data-change-stage-detail="check"] [data-change-card]')!.textContent).toContain("Keep the old words?");
  // The question is on the page already.
  expect(act1()).toBeNull();
  sound();
});

test("a session that asks in words, with no card: the way to answer is the session", async () => {
  await page({ runs: [at("ci", asked)], writer: session });
  expect(now()).toBe("asks a person (muted)");
  expect(q(".cho-act a")!.getAttribute("href")).toBe(`/conversation/${SES}`);
  sound();
});

const changeCard = JSON.parse(readFileSync(join(import.meta.dir, "../../../../shared/contracts/__fixtures__/changeCard/card.json"), "utf-8"));
test("a decision with a change card says its question once and draws one card", async () => {
  const row = card({ card: changeCard });
  set({ sessionDecisions: { [DEC]: row }, decisionDetails: { [DEC]: { _id: DEC, decision: row } } });
  await page({ runs: [at("gate", gate)], decision: row as any });
  const waits = q("[data-change-waits]")!;
  expect(waits.textContent!.split("Ship the new stop reasons?")).toHaveLength(2);
  expect(all("[data-change-waits] .cho-question a")[0]!.getAttribute("href")).toBe("/decisions/sd-9");
  expect(all("[data-change-waits] [data-decision-card]")).toHaveLength(0);
  expect(all("[data-change-waits] button").map((b) => b.textContent).join(" ")).toMatch(/Ship/);
  sound();
});

// A deploy that waits for a press.
const held = async (over: Record<string, any> = {}, more: Detail = {}) => { answers["deployTargets:view"] = { targets: [target(over)], productions: [] }; return page({ ...landed, reach: reach("waiting"), runs: [heldRun], ...more }); };

test("a held deploy has its press in the Deploy stage, and it opens a review", async () => {
  await held();
  expect([now(), open()]).toEqual(["deploy held (blue)", "deploy"]);
  expect(act1()).toBeNull();
  await click(q('[data-change-deploy="web"]'));
  expect(q("[data-switch-review], [role=dialog]")).not.toBeNull();
});

for (const [why, over, more, says] of [
  ["red CI", { queue: { head_ci: "failed", head_ci_url: "https://ci.test/1" } }, {}, "Its CI failed"],
  ["no rights", { can_deploy: false }, {}, "Not yours to deploy"],
  ["its own push sends it", { runs: "push" }, {}, "Sent by its own push"],
  ["a personal workspace", {}, { workspace: `user:${VIEWER_ID}` }, "Not yours to deploy"],
] as Array<[string, Record<string, any>, Detail, string]>) {
  test(`a held deploy nobody can press here says why and leads to Deploys: ${why}`, async () => {
    await held(over, more);
    expect(now()).toBe("deploy held (blue)");
    expect(q("[data-change-deploy]")).toBeNull();
    expect(q("[data-change-deploy-block]")!.textContent).toBe(says);
    expect(act1()).toBe("deploys");
    expect(q("[data-change-act]")!.getAttribute("href")).toMatch(/^\/deploys\?.*target=web/);
    sound();
  });
}

test("main is red: the head opens the red commit's CI, and nothing when that commit is unknown", async () => {
  answers["deployTargets:view"] = { targets: [target({ queue: { head_ci: "failed", head_sha: BASE } })], productions: [] };
  const red = await page({ runs: [at("wait_main")] });
  expect(now()).toBe("main is red (muted)");
  expect(q("[data-change-act]")!.getAttribute("href")).toBe(`/ci/acme/app/${BASE}`);
  // Land opens to what it waits for.
  expect(open()).toBe("land");
  expect(q('[data-fact="main"]')!.textContent).toBe(`CI failed on main${BASE.slice(0, 7)}`);
  await red.unmount();
  set({ deployTargets: {} });
  answers["deployTargets:view"] = { targets: [], productions: [] };
  await page({ runs: [at("wait_main")] });
  expect(act1()).toBeNull();
});

test("a deploy only its run knows of still opens to something", async () => {
  for (const [run, word] of [[{ ...heldRun, node_statuses: [{ node_id: "deploy", status: "running", started_at: CHANGE_NOW, result_preview: "web is going out in dp-9" }] }, "deploying"], [ended("Stopped: The deploy that carried this change failed", { current_node_id: "deploy_failed", merge: { sha: SHA, at: CHANGE_NOW }, node_statuses: [{ node_id: "deploy", status: "failed", started_at: CHANGE_NOW, completed_at: CHANGE_NOW }] }), "deploy failed"]] as Array<[any, string]>) {
    const m = await page({ ...landed, reach: null, reach_read: "read", runs: [run] });
    expect(q("[data-change-now]")!.dataset.changeNow).toBe(word);
    expect(open()).toBe("deploy");
    expect(q('[data-change-steps="deploy"]')).not.toBeNull();
    sound();
    await m.unmount();
  }
});

test("the pull request's number is said once, in the head, and links; a private one has none", async () => {
  const m = await page({ pr_number: 12, pr: pull({ review_decision: "APPROVED", checks_state: "success", checks: [{ name: "ci", status: "completed", conclusion: "success" }] }), branch: "say-why" });
  expect(q(".chr-where a")!.getAttribute("href")).toMatch(/12$/);
  expect(open()).toBe("land");
  expect(all("[data-change-landing-pull] li").map((l) => `${l.textContent} ${l.dataset.state}`)).toEqual(["Lands on main waiting", "Checks passed done", "Approved done"]);
  expect(m.text().split("#12")).toHaveLength(2);
  await m.unmount();
  const hidden = await page({ pr_number: 12, pr: { private: true }, branch: "say-why" });
  expect(q(".chr-where")!.textContent).toContain("a private pull request");
  expect(hidden.text()).not.toContain("12");
});

test("a target and a failing check are each named once", async () => {
  const m = await page({ ...landed, reach: reach("going_out") });
  expect(q('[data-change-stage-detail="deploy"]')!.textContent!.match(/\bweb/g)).toHaveLength(1);
  await m.unmount();
  await page({ pr_number: 12, pr: pull({ checks_state: "failure", checks: [{ name: "unit", status: "completed", conclusion: "failure" }] }) });
  expect(q('[data-change-stage-detail="check"]')!.textContent!.match(/unit/g)).toHaveLength(1);
});

test("why it stopped is said in the stage it stopped at", async () => {
  await page({ runs: [ended("Stopped: The branch could not be frozen")] });
  expect(q("[data-change-stage-line]")!.textContent).toBe("The branch could not be frozen");
});

test("a session at work on it reads as editing, and one that is not as between turns", async () => {
  set({ sessions: { [SES]: { _id: SES, title: "Fix the stop", status: "active", is_idle: false, agent_status: "working", updated_at: Date.now(), message_count: 3 } } });
  const m = await page({ writers: [writer()], writer: session });
  expect([now()!.split(" (")[0], q("[data-change-now]")!.dataset.changeNow, open()]).toEqual(["editing", "editing", "work"]);
  await m.unmount();
  set({ sessions: {} });
  await page({ writers: [writer()], writer: session });
  expect(now()).toBe("between turns (muted)");
});

test("why it was dropped stands under its now", async () => {
  await page({ closed_at: CHANGE_NOW, closed_note: "One box finds both." });
  expect(q("[data-change-closed-note]")!.textContent).toBe("One box finds both.");
});

test("Drop takes a line of why, and says what it withdraws only where the card was answered yes", async () => {
  const gated = { runs: [ended("Stopped: The merge was refused", { gate_decision_id: DEC, gate_decision_status: "answered" })] };
  const answer = (answer_index: number) => set({ decisionDetails: { [DEC]: { _id: DEC, decision: card({ status: "answered", answer_index }) } } });
  answer(1);
  await drop(gated);
  expect(q("[data-switch-review]")!.textContent).not.toContain("The approval it has");
  await mounted!.unmount();
  answer(0);
  await drop(gated);
  expect(q("[data-switch-review]")!.textContent).toContain("The approval it has");
  await type(q("[data-change-drop-note]"), "  Not needed ");
  await confirm();
  expect(acted).toEqual([["dropCodeChange", "chg-1", "Not needed"]]);
});

test("Drop says a pull request the reader may not see stays open, and names nothing of it", async () => {
  await drop({ pr_number: 12, pr: { private: true } });
  const said = q("[data-switch-review]")!.textContent!;
  expect(said).toContain("a private pull request, still open");
  expect(said).not.toContain("12");
});

test("the summary can be taken away, and a title cannot be left empty", async () => {
  spy("updateCodeChange");
  await page({ summary: "It names the cause." });
  await click(q('[data-change-edit="Edit the summary"]'));
  await type(q("[data-change-editing]"), "");
  await key(q("[data-change-editing]"), "Enter", { metaKey: true });
  expect(acted).toEqual([["updateCodeChange", "chg-1", { summary: "" }]]);
  await click(q('[data-change-edit="Edit the title"]'));
  await type(q("[data-change-editing]"), " ");
  await key(q("[data-change-editing]"), "Enter");
  expect(q("[data-change-editing]")!.getAttribute("aria-invalid")).toBe("true");
  await key(q("[data-change-editing]"), "Escape");
  expect(q("[data-change-title]")!.textContent).toBe("Say why it stopped");
  expect(acted).toHaveLength(1);
});

test("a task just picked is named by its pick, and one nothing can name offers the link again", async () => {
  let asked: any;
  const row = () => q("[data-change-task]")!;
  set({ openPalette: (o: any) => { asked = o; }, linkCodeChangeTask: async (_: string, id: string) => { set({ codeChanges: Object.fromEntries(Object.entries(st().codeChanges).map(([k, v]: any) => [k, { ...v, task_id: id }])) }); } });
  const m = await page();
  await click(q("[data-change-task-edit]"));
  await act(async () => { asked.pick.onPick({ kind: "task", id: "tsk2", label: "Stops say why" }); await new Promise((r) => setTimeout(r, 5)); });
  expect([row().dataset.changeTask, row().textContent]).toEqual(["linked", "ForStops say why"]);
  await m.unmount();
  set({ codeChanges: {}, codeChangeDetails: {} });
  await page({ task_id: "tsk3" });
  expect([row().dataset.changeTask, row().textContent]).toEqual(["unread", "Link a task"]);
});

test("code that was read and holds no file is not code nobody recorded", async () => {
  const id = fixtureId("prone");
  set({ pullRequestDetails: { [id]: { _id: id, files: [] } } });
  answers["pull_requests:webGet"] = { _id: id, files: [] };
  await page({ pr_number: 12, pr: pull() });
  expect(q("[data-change-code-why]")!.dataset.changeCodeWhy).toBe("empty");
});

test("on a pass of several sessions the reply says which one hears it", async () => {
  await page({ writer: session, checkout_key: "dev:/w/app", writers: [writer({ commit_subject: "Say why it stopped" }), { private: true }] });
  expect(q("[data-change-reply] textarea")!.getAttribute("placeholder")).toBe("Message Fix the stop");
});

test("code whose read failed offers another try", async () => {
  await page({ pr_number: 12, pr: pull() });
  expect(q("[data-change-code-why]")!.dataset.changeCodeWhy).toBe("error");
  const id = fixtureId("prone");
  set({ pullRequestDetails: { [id]: { _id: id, files: [file("src/stop.ts")] } } });
  await click(all("[data-change-code] button").find((b) => b.textContent === "Try again")!);
  expect(q("[data-change-code]")!.textContent).toContain("src/stop.ts");
});

test("a pass landed as one commit lists only the files its visible sessions wrote", async () => {
  set({ commits: { [SHA]: { _id: SHA, sha: SHA, files: [file("src/stop.ts"), file("src/secret.ts")] } } });
  const m = await page({ ...landed, landed_base_sha: undefined, checkout_key: "dev:/w/app", reach: reach("live"), writers: [writer({ commit_subject: "Say why it stopped" }), { private: true }] });
  const code = q("[data-change-code]")!.textContent!;
  expect(m.text()).not.toContain("secret");
  expect(code).toContain("Private session");
  expect(code).not.toMatch(/\d+ commit/);
});

test("a held change whose own read fails keeps its record and offers nothing that acts on it", async () => {
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped", runs: [checkingRun("r1", { user_id: VIEWER_ID })], decision: null });
  const first = await show();
  expect(now()).toBe("checking (yellow)");
  await first.unmount();
  delete answers["codeChanges:get"];
  const m = await show();
  expect(q("[data-change-title]")!.textContent).toBe("Say why it stopped");
  // An hour old "checking" is not where it is.
  expect(now()).toBeNull();
  expect([q("[data-change-drop]"), q(".cho-act"), q("[data-change-stages]")]).toEqual([null, null, null]);
  expect(m.text()).toContain("The rest of this change didn't load");
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped" });
  await click(all("button").find((b) => b.textContent === "Try again")!);
  expect(q("[data-change-drop]")).not.toBeNull();
});

// ── the page read as a person reads it ───────────────────────────────────────

test("the round's own review and CI speak in the steps, in color and in words", async () => {
  await page({ runs: [at("brief", { ci_verdict: { green: true, sha: SHA, at: CHANGE_NOW }, review_verdict: { verdict: "changes", at: CHANGE_NOW }, node_statuses: ["ci", "review"].map((node_id) => ({ node_id, status: "completed", started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 6e5 })) })] });
  const said = Object.fromEntries(all("[data-run-step]").map((s) => [s.dataset.runStep, `${s.dataset.stepState} ${s.textContent}`]));
  expect(said.review).toBe("failed ReviewAsked for changes");
  expect(said.ci).toMatch(/^done .*Passed/);
  // One line that adds the two up is not said over them.
  expect(q("[data-change-stage-line]")).toBeNull();
});

test("the steps leave out how the flow is wired, and the one under way leads", async () => {
  const past = (node_id: string) => ({ node_id, status: "completed", started_at: CHANGE_NOW - 9e5, completed_at: CHANGE_NOW - 6e5 });
  await page({ runs: [at("review", { node_statuses: [past("pr"), past("checks"), past("ci"), { node_id: "review", status: "running", started_at: CHANGE_NOW - 6e5 }] })] });
  expect(all("[data-run-step]").map((s) => s.dataset.runStep)).toEqual(["review", "ci"]);
  expect(q("[data-step-focus]")!.dataset.runStep).toBe("review");
  // The name is there at every width.
  for (const l of all("[data-step-label]")) expect(l.className).not.toMatch(/hidden/);
});

test("a deploy that failed says why, where its record does", async () => {
  const dp = { ...deploy(1, "failed"), note: "The image would not start: port 8080 is taken" };
  await page({ ...landed, reach: reach("failed", { deploy: dp }) });
  expect(now()).toBe("deploy failed (red)");
  const id = q("[data-target-state] .cho-id")!.textContent;
  expect([id, q("[data-target-why]")?.textContent]).toEqual([dp.short_id, dp.note]);
});

test("the session it came from is said by its name, or by its id where the change has the same one", async () => {
  const same = await page({ owner: "Sam", writers: [writer({ title: "Say why it stopped" })], writer: session });
  expect(q("[data-change-owner]")!.textContent).toContain("Sam");
  expect(q("[data-change-writer]")!.textContent).toBe("jx7abcd");
  expect(q("[data-change-writer] a")!.getAttribute("aria-label")).toBe("Its session, Say why it stopped");
  await same.unmount();
  await page({ owner: "Sam", writers: [writer({ title: "Stops" })], writer: session });
  expect(q("[data-change-writer]")!.textContent).toBe("Stops");
});

test("a live change says when it went live and how long it took", async () => {
  await page({ ...landed, started_at: landed.landed_at - 2 * 3_600_000, reach: reach("live") });
  expect(q("[data-change-settled]")!.textContent).toMatch(/took \d+h/);
});

test("a touch screen has one way in to its edits, and the pencils keep their names", async () => {
  await page({ summary: "It names the cause." });
  expect(q("[data-editing]")).toBeNull();
  await click(q("[data-change-touch-edit]"));
  expect([q("[data-change-object]")!.dataset.editing, q("[data-change-touch-edit]")!.getAttribute("aria-pressed")]).toEqual(["", "true"]);
  expect(all("[data-change-edit]").map((b) => b.getAttribute("aria-label"))).toEqual(["Edit the title", "Edit the summary"]);
});

test("a stage nobody can speak for says so in words and is no press", async () => {
  await page({ ...landed, reach: null, reach_read: "unreadable" });
  const cells = all('.cho-stage[data-state="unknown"]');
  expect(cells.length).toBeGreaterThan(0);
  for (const c of cells) if (c.dataset.now === undefined) { expect(c.tagName).toBe("DIV"); expect(c.textContent).toMatch(/Private|Not recorded|Reading/); }
});

test("a run that has not begun is opened from Work, and no later stage opens", async () => {
  await page({ runs: [checkingRun("r1", { user_id: VIEWER_ID, status: "pending", current_node_id: undefined, node_statuses: [] } as any)] });
  expect(now()).toContain("starting");
  expect(q('[data-change-stage-detail="work"] [data-change-attempt]')!.getAttribute("href")).toBe("/workflows/runs/r1");
  expect(q('.cho-stage[data-stage="check"]')!.hasAttribute("data-press")).toBe(false);
});

test("a change whose run stopped says who has it now, and opens that session", async () => {
  await page({ runs: [checkingRun("r1", { user_id: VIEWER_ID, status: "failed", fail_reason: "Stopped: the tests fail", owed: { why: "A new session has it", session } } as any)] });
  expect(q("[data-change-next]")!.textContent).toBe("A new session has it");
  expect(q("[data-change-next] a")!.getAttribute("href")).toBe(`/conversation/${session.conversation_id}`);
});

test("a stopped change that waits opens what it waits for, and says it once", async () => {
  await page({ runs: [checkingRun("r1", { user_id: VIEWER_ID, status: "failed", fail_reason: "Stopped: the tests fail", owed: { why: "Waits for ct-77", by: "blocked", session } } as any)] });
  expect(q("[data-change-next] a")!.getAttribute("href")).toContain("/tasks/ct-77");
  expect(q("[data-change-now]")!.textContent).not.toContain("waits for");
  expect(q("[data-change-now]")!.dataset.tone).toBe("muted");
});
