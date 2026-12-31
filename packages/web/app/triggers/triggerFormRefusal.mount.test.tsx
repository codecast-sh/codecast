// The trigger form judges what it is about to save before it closes. A change the shared rule refuses stays in the form
// with what the person typed and a plain reason, the pin the trigger carries is shown in a control that takes it off in
// the same save, and a limit only the server holds is shown when the server says it. Read-only is offered only to a client
// that can hold it. The saves go through the real store.
import { afterEach, expect, test } from "bun:test";
import { toast } from "sonner";
import { canUndo, getUndoHistory, setUndoNotifier, undoEntry, _resetUndoStacks } from "@platform/engine";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { CODECAST_UNDO_NOTIFIER, undoEntryToastId } = await import("../../store/undoStack");
const { TriggerForm } = await import("./page");
const { TriggerRunsOn } = await import("../../components/triggers/TriggerRunsOn");
const { triggerSig } = await import("../../hooks/useSyncTriggers");
const { applyDispatchFailure } = await import("../../lib/dispatchBinding");

const convex = offlineConvexClient();
const OWNER = "users_samvit";
const base = { _id: "tr1", short_id: "tr-1", user_id: OWNER, title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "claude", mode: "apply", project_path: "/repo" };
const pinned = { ...base, cc_account: "work" };

const mounted: Array<() => Promise<void>> = [];
afterEach(async () => { while (mounted.length) await mounted.pop()!(); (convex as any).mutation = realMutation; _resetUndoStacks(); });
const realMutation = convex.mutation.bind(convex);
/** What the server answers a store action's write with, through the real rail and the real failure handler. */
const answer = (fn: (action: string, args: any[]) => Promise<unknown>) => {
  (useInboxStore.getState() as any)._setDispatch(fn);
  (useInboxStore.getState() as any)._setDispatchError(applyDispatchFailure);
};
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); };

async function mount(props: { editTask?: any; seedTask?: any }, viewer = OWNER) {
  useInboxStore.setState({ currentUser: { _id: viewer }, agentTasks: props.editTask ? { [props.editTask._id]: props.editTask } : {}, foreignTriggers: {} } as any);
  const closed: number[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => closed.push(1)} {...props} /></MemoryRouter>
    </ConvexProvider>,
  ));
  const unmount = async () => { await act(async () => root.unmount()); host.remove(); };
  mounted.push(unmount);
  const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name || b.getAttribute("aria-label") === name) as HTMLButtonElement | undefined;
  const click = (el: HTMLElement | undefined) => act(async () => el!.click());
  const typeInto = (el: HTMLTextAreaElement | HTMLInputElement, value: string) => act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return {
    host, closed, button, click, typeInto,
    alert: () => host.querySelector('[role="alert"]')?.textContent ?? null,
    prompt: () => host.querySelector("textarea") as HTMLTextAreaElement,
    save: () => button("Save changes")!,
    runsOn: () => (host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement | null)?.value,
    pick: (label: string, value: string) => act(async () => {
      const el = host.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }),
    row: (id = "tr1") => (useInboxStore.getState() as any).agentTasks[id],
    text: () => host.textContent ?? "",
  };
}

test("a change the rule refuses stays in the form with what was typed, and nothing is saved or closed", async () => {
  const f = await mount({ editTask: pinned });
  await f.typeInto(f.prompt(), "Sweep twice");
  await f.click(f.host.querySelector('input[type="checkbox"]') as HTMLElement);
  await f.pick("Agent", "codex");
  expect(f.alert()).toBe("codex runs cannot be read-only. Turn read-only off, or run it as claude");
  expect(f.alert()).not.toContain("--");
  expect(f.save().disabled).toBe(true);
  await f.click(f.save());
  expect(f.closed).toEqual([]);
  expect(f.prompt().value).toBe("Sweep twice");
  expect(f.row()).toMatchObject({ agent_type: "claude", cc_account: "work", prompt: "Sweep" });
});

test("taking the pin off is part of the same save, and the undo brings the agent and the pin back together", async () => {
  const f = await mount({ editTask: pinned });
  expect(f.runsOn()).toBe("account:work");
  await f.pick("Agent", "codex");
  expect(f.text()).toContain("account work comes off");
  expect(f.alert()).toBeNull();
  await f.click(f.save());
  expect(f.closed).toEqual([1]);
  expect(f.row()).toMatchObject({ agent_type: "codex" });
  expect(f.row().cc_account).toBeUndefined();
  expect(undoEntry(getUndoHistory().items[0]!.id)).toBe(true);
  expect(f.row()).toMatchObject({ agent_type: "claude", cc_account: "work" });
});

test("a profile pin is shown the same way and goes with the save", async () => {
  const f = await mount({ editTask: { ...base, claude_profile: "claude-go" } });
  expect(f.runsOn()).toBe("profile:claude-go");
  await f.pick("Agent", "codex");
  expect(f.text()).toContain("profile claude-go comes off");
  await f.click(f.save());
  expect(f.row().claude_profile).toBeUndefined();
});

const TR = "r".repeat(32);
const audited = { ...pinned, _id: TR, agent_definition: "auditor" };
const REFUSAL = '[CONVEX M(dispatch:dispatch)] [Request ID: abc123] Server Error Uncaught Error: codex runs cannot be read-only and the definition "auditor" is read-only. Run it as claude, or set the definition to apply at handler (../convex/agentTasks.ts:2245:20) Called by client';

test("a limit only the server holds is shown when it refuses, in the form, and the text is kept", async () => {
  const f = await mount({ editTask: audited });
  const calls: Array<[string, any[]]> = [];
  answer(async (action, args) => { calls.push([action, args]); throw new Error(REFUSAL); });
  await f.typeInto(f.prompt(), "Sweep twice");
  await f.pick("Runs on", "");
  await f.pick("Agent", "codex");
  await f.click(f.save());
  await act(async () => { await until(() => f.alert() !== null); });
  expect(calls[0]![0]).toBe("editTriggerChecked");
  expect(calls[0]![1]).toMatchObject([TR, { agent_type: "codex", cc_account: "" }]);
  expect(f.alert()).toBe('codex runs cannot be read-only and the definition "auditor" is read-only. Run it as claude, or set the definition to apply');
  expect(f.closed).toEqual([]);
  expect(f.prompt().value).toBe("Sweep twice");
  // The painted edit is taken back, leaves nothing to undo, and no second toast names the action.
  expect(f.row(TR)).toMatchObject({ agent_type: "claude", cc_account: "work", prompt: "Sweep" });
  expect(canUndo()).toBe(false);
  expect((useInboxStore.getState() as any).lastDispatchFailure ?? null).toBeNull();
});

test("what the server refused goes away when the agent, read-only or the pin changes, each on its own", async () => {
  const REASON = 'codex runs cannot be read-only and the definition "auditor" is read-only. Run it as claude, or set the definition to apply';
  const unpinned = { ...base, _id: TR, agent_definition: "auditor" };
  const refused = async (editTask: any, before: (f: Awaited<ReturnType<typeof mount>>) => Promise<void>) => {
    const f = await mount({ editTask });
    answer(async () => { throw new Error(REFUSAL); });
    await before(f);
    await f.click(f.save());
    await act(async () => { await until(() => f.alert() !== null); });
    expect(f.alert()).toBe(REASON);
    return f;
  };
  const byAgent = await refused(unpinned, (f) => f.pick("Agent", "codex"));
  await byAgent.pick("Agent", "claude");
  expect(byAgent.alert()).toBeNull();

  const box = (f: Awaited<ReturnType<typeof mount>>) => f.host.querySelector('input[type="checkbox"]') as HTMLElement;
  const byMode = await refused(unpinned, (f) => f.click(box(f)));
  await byMode.click(box(byMode));
  expect(byMode.alert()).toBeNull();

  const byPin = await refused(audited, (f) => f.pick("Runs on", ""));
  await byPin.typeInto(byPin.prompt(), "Sweep twice");
  expect(byPin.alert()).toBe(REASON); // the text was not what it refused
  await byPin.pick("Runs on", "account:work");
  expect(byPin.alert()).toBeNull();
});

test("an edit the server has to judge says Saved with the same Undo as any other, once it is accepted and not before", async () => {
  setUndoNotifier(CODECAST_UNDO_NOTIFIER);
  const shown = () => (toast.getHistory() as Array<{ id: string | number; title?: unknown; action?: any }>);
  const f = await mount({ editTask: audited });
  let settle!: (v: unknown) => void;
  answer(() => new Promise((resolve) => { settle = resolve; }));
  const n = shown().length;
  await f.pick("Runs on", "");
  await f.click(f.save());
  expect(shown().slice(n)).toEqual([]);
  await act(async () => { settle(true); await until(() => f.closed.length > 0); });
  expect(shown().slice(n)).toMatchObject([{ id: undoEntryToastId(getUndoHistory().items[0]!.id), title: "Saved" }]);
  expect(shown().at(-1)!.action).toBeTruthy();
});

test("a refused edit raises no Saved", async () => {
  const n = toast.getHistory().length;
  const f = await mount({ editTask: audited });
  answer(async () => { throw new Error(REFUSAL); });
  await f.pick("Runs on", "");
  await f.click(f.save());
  await act(async () => { await until(() => f.alert() !== null); });
  expect((toast.getHistory() as Array<{ title?: unknown }>).slice(n).map((t) => t.title)).toEqual(["Failed to save"]);
});

test("an edit the server has to judge closes on its answer and is one undo, and one parked offline is not called refused", async () => {
  const f = await mount({ editTask: audited });
  let settle!: (v: unknown) => void;
  answer(() => new Promise((resolve) => { settle = resolve; }));
  await f.pick("Runs on", "");
  await f.click(f.save());
  expect(f.closed).toEqual([]);
  await act(async () => { settle(true); await until(() => f.closed.length > 0); });
  expect(f.row(TR).cc_account).toBeUndefined();
  expect(undoEntry(getUndoHistory().items[0]!.id)).toBe(true);
  expect(f.row(TR).cc_account).toBe("work");

  const { DispatchNotWiredError } = await import("../../store/mutativeMiddleware");
  const g = await mount({ editTask: audited });
  const real = useInboxStore.getState().editTriggerChecked;
  useInboxStore.setState({ editTriggerChecked: async () => { throw new DispatchNotWiredError("editTriggerChecked", true); } } as any);
  try {
    await g.pick("Runs on", "");
    await g.click(g.save());
    expect(g.closed).toEqual([1]);
    expect(g.alert()).toBeNull();
  } finally { useInboxStore.setState({ editTriggerChecked: real } as any); }
});

test("a trigger set from the form shows the server's reason in the form, whoever the trigger is for", async () => {
  const f = await mount({});
  await f.typeInto(f.prompt(), "Run the suite");
  (convex as any).mutation = async () => { throw new Error("[CONVEX M(agentTasks:webCreate)] Server Error Uncaught Error: Your plan allows 3 triggers at a time"); };
  await f.click(f.button("Set trigger"));
  const confirm = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Set trigger") && !f.host.contains(b));
  await act(async () => (confirm as HTMLButtonElement).click());
  expect(f.alert()).toBe("Your plan allows 3 triggers at a time");
  expect(f.closed).toEqual([]);
  expect(f.prompt().value).toBe("Run the suite");
});

test("a teammate sees that the trigger is pinned and no name, has no control to remove it, and is told why the form is locked", async () => {
  const mate = { ...base, cc_account: undefined, pinned: true };
  const f = await mount({ editTask: mate }, "users_mate");
  expect(f.text()).toContain("Pinned by its owner");
  expect(f.text()).not.toContain("work");
  expect(f.runsOn()).toBeUndefined();
  expect(f.text()).toContain("Only its owner can change what it runs");
  const owner = await mount({ editTask: pinned });
  expect(owner.text()).not.toContain("Only its owner can change what it runs");
});

test("a pin beside an agent that cannot take it is shown and can be removed, and a save that touches neither is not held up", async () => {
  const odd = { ...pinned, agent_type: "codex" };
  const f = await mount({ editTask: odd });
  expect(f.runsOn()).toBe("held:other");
  expect(f.text()).toContain("account work");
  expect(f.host.querySelector<HTMLSelectElement>('select[aria-label="Runs on"]')!.title).toBe("account work");
  expect(f.alert()).toBeNull();
  const title = f.host.querySelector('input[placeholder^="Optional: named"]') as HTMLInputElement;
  await f.typeInto(title, "Renamed");
  await f.click(f.save());
  expect(f.closed).toEqual([1]);
  expect(f.row().title).toBe("Renamed");
});

test("read-only is offered to a client that can hold it, and a switch with the box ticked is refused where it shows", async () => {
  const fresh = await mount({});
  expect(fresh.host.querySelector('input[type="checkbox"]')).toBeTruthy();
  await fresh.pick("Agent", "codex");
  expect(fresh.host.querySelector('input[type="checkbox"]')).toBeNull();
  expect(fresh.text()).toContain("read-only: claude only");

  const f = await mount({ editTask: { ...base, mode: "propose" } });
  await f.pick("Agent", "codex");
  expect((f.host.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
  expect(f.alert()).toBe("codex runs cannot be read-only. Turn read-only off, or run it as claude");
  expect(f.save().disabled).toBe(true);
  await f.click(f.host.querySelector('input[type="checkbox"]') as HTMLElement);
  expect(f.alert()).toBeNull();
  await f.click(f.save());
  expect(f.row()).toMatchObject({ agent_type: "codex", mode: "apply" });
});

test("the one stored codex row that was armed read-only still saves an edit", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "codex", mode: "propose" } });
  expect(f.alert()).toBeNull();
  const title = f.host.querySelector('input[placeholder^="Optional: named"]') as HTMLInputElement;
  await f.typeInto(title, "Renamed");
  await f.click(f.save());
  expect(f.closed).toEqual([1]);
  expect(f.row()).toMatchObject({ title: "Renamed", mode: "propose", agent_type: "codex" });
});

test("the confirm sheet of a copy says which account pays, and the machine's login when there is no pin or it is not the viewer's", async () => {
  const open = async (seedTask: any, viewer = OWNER) => {
    const f = await mount({ seedTask }, viewer);
    await f.click(f.button("Set trigger"));
    const row = document.body.querySelector('[data-switch-row="Runs on"]')?.textContent ?? null;
    await mounted.pop()!();
    return { f, row };
  };
  expect((await open(pinned)).row).toContain("account work");
  expect((await open({ ...base, claude_profile: "claude-go" })).row).toContain("profile claude-go");
  expect((await open({ ...pinned, user_id: "users_other", cc_account: undefined, pinned: true })).row).toContain("The machine's login");
  expect((await open(base)).row).toContain("The machine's login");
});

test("the label of a row does not break, so Project stays on one line on a phone", async () => {
  const f = await mount({});
  const label = [...f.host.querySelectorAll("span")].find((s) => s.textContent === "Project")!;
  expect(label.className).toContain("whitespace-nowrap");
});

test("the pin has a line of its own on the trigger's page, whole, and a teammate reads only that it is pinned", async () => {
  const long = "sample-client-billing-account-europe-with-a-long-name";
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(async () => { await act(async () => root.unmount()); host.remove(); });
  await act(async () => root.render(<TriggerRunsOn task={{ cc_account: long }} />));
  const name = [...host.querySelectorAll("span")].find((s) => s.textContent === `account ${long}`)!;
  expect(name).toBeTruthy();
  expect(name.className).not.toContain("truncate");
  expect(name.className).toContain("break-words");
  await act(async () => root.render(<TriggerRunsOn task={{ pinned: true }} />));
  expect(host.textContent).toContain("Pinned by its owner");
  await act(async () => root.render(<TriggerRunsOn task={{}} />));
  expect(host.textContent).toBe("");
});

test("an open page updates when the agent, the pin or the definition of its trigger changes", () => {
  const sig = (o: Record<string, unknown>) => triggerSig({ ...pinned, ...o });
  expect(sig({ agent_type: "codex" })).not.toBe(sig({}));
  expect(sig({ cc_account: undefined })).not.toBe(sig({}));
  expect(sig({ claude_profile: "claude-go" })).not.toBe(sig({}));
  expect(sig({ pinned: true })).not.toBe(sig({}));
  expect(sig({ agent_definition: "auditor" })).not.toBe(sig({}));
});
