import assert from "node:assert/strict";
import { test } from "bun:test";

import { closeDomWindow } from "../../test-helpers/domGlobals";
async function verifyHireFlow() {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "NodeFilter", "MutationObserver", "CustomEvent", "Event", "getComputedStyle"]) {
    Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
  }
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text: string) => { copied.push(text); } } });
  const { mock } = await import("bun:test");
  const project = { _id: "project-1", title: "Product", workspace: "team:fixture-team", status: "active", task_counts: { total: 0, done: 0, in_progress: 0 }, plan_count: 0, doc_count: 0, active_plan_count: 0, created_at: 1, updated_at: 1 };
  // The hook module's other exports stay real: a mock that names one export drops the rest for every importer in the graph.
  const realWorkspace = { ...(await import("../../hooks/useWorkspaceCollection")) };
  mock.module("../../hooks/useWorkspaceCollection", () => ({ ...realWorkspace, useWorkspaceCollection: (key: string) => key === "projects" ? [project] : [] }));
  mock.module("../../hooks/useScopeQueries", () => ({ useScopeSummary: () => ({ data: undefined }) }));
  // The form's other server read: what the new role would take over (R1).
  mock.module("../../hooks/useTakeoverPreviews", () => ({ useTakeoverPreviews: () => ({ byKey: {}, ready: true }) }));
  // The template reads and writes (org-hire.md H3): one catalog entry, and a post that records the spec.
  const proposed: any[] = [];
  const learningSet: boolean[] = []; let learningOn = false; const lessonRows: any[] = [];
  const manifest = { schemaVersion: 2, id: "growth", version: "2.0.0", name: "CMO", description: "One project CMO", role: { name: "CMO", handle: "{{instance}}-cmo", charter: "c.md", caps: { hands_per_day: 4, wakes_per_day: 12, tokens_per_day: 200000 } }, inputs: [{ key: "product.domain", label: "Apex domain", kind: "string", required: true }, { key: "accounts.ads", label: "Ads credentials", kind: "secret" }], authority: [{ id: "site-write", kind: "write", label: "Ship pages" }], setup: [{ id: "sc", title: "Verify the domain", who: "human" }], routines: [{ id: "weekly", title: "Weekly", every: "7d", prompt: "w.md" }] };
  const catalog = [
    { template_id: "eng-lead", workspace: "codecast", name: "Engineering Lead", description: "Leads one project", latest: { version: "1.0.0", digest: "e".repeat(64) }, latest_status: "stable", installable: true, asks: { inputs: 0, secrets: 0, authority: 0, setup: 0, routines: 1 }, manifest: { ...manifest, id: "eng-lead", name: "Engineering Lead", inputs: [], authority: [], setup: [], role: { ...manifest.role, handle: "{{instance}}-eng" } } },
    { template_id: "growth", workspace: "codecast", name: "CMO", description: "One project CMO", latest: { version: "2.0.0", digest: "a".repeat(64) }, latest_status: "stable", installable: true, asks: { inputs: 2, secrets: 1, authority: 1, setup: 1, routines: 1 }, manifest },
    // Published without its snapshot: readable, not hireable; the card says so and offers nothing.
    { template_id: "draft", workspace: "team:fixture-team", name: "Draft role", description: "A release with no files", latest: { version: "0.1.0", digest: "b".repeat(64) }, latest_status: "draft", installable: false, asks: { inputs: 0, secrets: 0, authority: 0, setup: 0, routines: 1 }, manifest: { ...manifest, id: "draft", inputs: [], authority: [], setup: [] } },
  ];
  // A lead's own template hire, by role id: what instanceForRole answers for it.
  const leadInstances: Record<string, any> = {};
  mock.module("../../hooks/useTemplateHire", () => ({
    useTemplateCatalog: () => ({ templates: catalog, ready: true }),
    useTemplateInstance: (roleId?: string) => ({ instance: (roleId && leadInstances[roleId]) ?? null, ready: true }),
    useTemplateActions: () => ({ propose: async (spec: any) => { proposed.push(spec); return { short_id: "op-9", link: "/org?proposal=op-9" }; }, markSetup: async () => {}, activate: async () => {}, requestBind: async () => ({}), setLearning: async (_team: string | undefined, enabled: boolean) => { learningSet.push(enabled); learningOn = enabled; } }),
    useTemplateLearning: () => ({ learning: { enabled: learningOn, can_change: true, changed_by: null }, ready: true }),
    useInstanceLessons: () => ({ lessons: lessonRows, ready: true }),
    sealSecret: async () => ({}),
  }));
  const React = await import("react");
  const { act } = React;
  const { createRoot } = await import("react-dom/client");
  const { HireRoleDialog } = await import("./HireRoleDialog");
  const { ORG_FIXTURE } = await import("./orgFixture");
  const created: any[] = [];
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<HireRoleDialog open onClose={() => {}} tree={ORG_FIXTURE} meId="fixture-user-me" initialProjects={[project]} projectPath="/src/product" onCreate={(input) => created.push(input)} />));
  const button = (text: string) => {
    const el = [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent === text);
    assert.ok(el, `Missing button "${text}". Rendered dialog: ${document.querySelector('[role="dialog"]')?.textContent ?? document.body.innerHTML}`);
    return el;
  };
  button("From a template");
  const change = async (selector: string, value: string) => {
    const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    assert.ok(el, selector);
    await act(async () => {
      Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  await change('input[placeholder="Head of Growth"]', "Growth lead");
  await change("textarea", "Keep my custom charter exactly.");
  await act(async () => button("From a template").click());
  // The folder path for authors stays behind its fold: a command, copied, never run.
  assert.equal(button("Copy command").disabled, true);
  await change('input[placeholder="/path/to/templates/growth"]', "/src/templates/growth");
  await change('input[name="folder-instance"]', "product-growth");
  assert.equal(button("Copy command").disabled, false);
  assert.match(document.body.textContent!, /creates the role with its routines paused/);
  assert.match(document.body.textContent!, /Spending and publishing need separate authorization/);
  await act(async () => button("Copy command").click());
  assert.equal(copied.length, 1);
  assert.match(copied[0], /--project 'project-1'.*--team 'fixture-team'/);
  assert.equal(created.length, 0);
  // The gallery (H3): the built-in Head of People and Executive Assistant lead
  // (org-staffing.md S6, S30: the fixture org has neither), then one card per
  // template, the hire offered only where the workspace can take it.
  assert.equal(document.querySelector("[data-hire-stage]")!.getAttribute("data-hire-stage"), "gallery");
  const cards = [...document.querySelectorAll<HTMLElement>("[data-template-card]")].map((el) => [el.dataset.templateCard, el.dataset.hireable]);
  assert.deepEqual(cards, [["head-of-people", "true"], ["executive-assistant", "true"], ["eng-lead", "true"], ["growth", "true"], ["draft", "false"]]);
  assert.ok(document.querySelector('[data-template-card="eng-lead"] [data-template-card-leads]'), "the default lead is badged");
  assert.equal(document.querySelector('[data-template-card="growth"] [data-template-card-leads]'), null);
  const growth = document.querySelector<HTMLElement>('[data-template-card="growth"]')!;
  // What a hire costs, in counts on one line; what every card shares (the publisher, the lead rule) is not repeated on each.
  assert.equal(growth.querySelector("[data-template-asks]")!.textContent, "Asks 1 answer · 1 secret · 1 permission · 1 setup step");
  assert.match(growth.textContent!, /Weekly\s*weekly/);
  assert.doesNotMatch(growth.textContent!, /by Codecast|under the lead/);
  const draft = document.querySelector<HTMLElement>('[data-template-card="draft"]')!;
  assert.match(draft.querySelector("[data-template-card-reason]")!.textContent!, /Not ready to hire/);
  assert.equal(draft.querySelector("[data-template-card-hire]"), null);
  assert.equal(document.querySelector("[data-template-form]"), null, "no form before a card is picked");
  // The learning switch (H12) is a workspace's choice: it meets the person once, under the gallery, off, with its one sentence; a flip is one write.
  assert.equal(document.querySelector("[data-template-learning]")!.getAttribute("data-template-learning"), "false");
  assert.match(document.querySelector("[data-template-learning]")!.textContent!, /generalized lessons about the template: never transcripts, quotes, names, customer data or code/);
  await act(async () => document.querySelector<HTMLElement>('[data-template-learning] [role="switch"]')!.click());
  assert.deepEqual(learningSet, [true]);
  await act(async () => growth.querySelector<HTMLButtonElement>("[data-template-card-hire]")!.click());
  assert.equal(document.querySelector("[data-hire-stage]")!.getAttribute("data-hire-stage"), "form");
  assert.ok(document.querySelector('[data-template-chosen="growth"]'));
  assert.equal(button("Propose the hire").disabled, true);

  // Back to the gallery and forward again keeps nothing half typed.
  await act(async () => document.querySelector<HTMLButtonElement>("[data-template-back]")!.click());
  assert.ok(document.querySelector("[data-template-gallery]"));
  await act(async () => document.querySelector<HTMLButtonElement>('[data-template-card="growth"] [data-template-card-hire]')!.click());
  assert.match(document.querySelector("[data-template-secrets]")!.textContent!, /^After you accept, on the role page, sealed to its machine: Ads credentials$/);
  assert.equal(document.querySelector("[data-template-learning]"), null, "the workspace's learning switch stays on the gallery");
  // No lead on the project yet: the form says this role would lead it and offers the Engineering Lead first.
  assert.match(document.body.textContent!, /Product has no lead yet, so this role would lead it/);
  await act(async () => document.querySelector<HTMLButtonElement>("[data-template-hire-lead-first]")!.click());
  assert.ok(document.querySelector('[data-template-chosen="eng-lead"]'));
  assert.equal(document.querySelector("[data-template-no-lead]"), null, "the lead template gets no nudge");
  await act(async () => document.querySelector<HTMLButtonElement>("[data-template-back]")!.click());
  await act(async () => document.querySelector<HTMLButtonElement>('[data-template-card="growth"] [data-template-card-hire]')!.click());
  await change('input[name="input:product.domain"]', "product.example");
  assert.equal(document.querySelector<HTMLInputElement>('input[name="template-instance"]')!.value, "product-growth");
  assert.match(document.body.textContent!, /A new role CMO @product-growth-cmo, reporting to me, leading Product, that starts work on its own/);
  assert.match(document.body.textContent!, /Authority outside codecast: write \(Ship pages\)/);
  assert.equal(button("Propose the hire").disabled, false);
  await act(async () => document.querySelector("[data-template-form]")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  assert.equal(created.length, 0, "a template hire never calls the manual create");
  assert.equal(proposed.length, 1);
  assert.deepEqual(proposed[0].changes.map((c: any) => c.kind), ["role", "authority", "hire"]);
  assert.equal(proposed[0].team_id, "fixture-team");
  assert.match(document.body.textContent!, /Proposed\. Nothing has changed yet\./);
  assert.match(document.body.textContent!, /the role's page has one button left, Set up/);
  assert.doesNotMatch(document.body.textContent!, /cast org template bind/);
  assert.ok(document.querySelector("[data-template-posted='op-9']"));
  await act(async () => button("Write a role").click());
  assert.equal(document.querySelector("textarea")!.value, "Keep my custom charter exactly.");
  assert.equal(document.querySelector<HTMLInputElement>('input[placeholder="Head of Growth"]')!.value, "Growth lead");
  assert.equal(button("Create and start").disabled, false);
  await act(async () => button("Create and start").click());
  assert.equal(created.length, 1);
  assert.equal(created[0].charter, "Keep my custom charter exactly.");
  assert.equal(created[0].caps, undefined);
  assert.equal(created[0].handle, "growth-lead");
  assert.equal(created[0].project_path, "/src/product");
  assert.equal(created[0].provision, true);
  assert.equal(created[0].trust_stage, undefined);
  assert.deepEqual(created[0].scope, { project_ids: ["project-1"], plan_ids: [] });
  await act(async () => button("From a template").click());
  // Back on the template tab, the posted state stands: the hire was proposed once and is not offered again.
  assert.ok(document.querySelector("[data-template-posted='op-9']"));
  assert.equal(document.querySelector("[data-template-form]"), null);
  await act(async () => root.unmount());

  // A project whose lead was hired from the same template: the form gives the
  // work to the lead rather than hiring a second one under it, and offers
  // nothing when the lead already runs it on this project.
  const lead = { ...ORG_FIXTURE.roles[0], _id: "lead-1", handle: "product-cmo", name: "CMO", status: "active", scope: { project_ids: ["project-1"], plan_ids: [] } };
  const withLead = { ...ORG_FIXTURE, roles: [...ORG_FIXTURE.roles, lead] } as typeof ORG_FIXTURE;
  const pickGrowth = async () => {
    const again = createRoot(document.getElementById("root")!);
    await act(async () => again.render(<HireRoleDialog open onClose={() => {}} tree={withLead} meId="fixture-user-me" initialProjects={[project]} initialMode="template" onCreate={() => {}} />));
    await act(async () => document.querySelector<HTMLButtonElement>('[data-template-card="growth"] [data-template-card-hire]')!.click());
    return again;
  };
  leadInstances["lead-1"] = { template_id: "growth", version: "2.0.0", project_id: "another-project" };
  let again = await pickGrowth();
  assert.equal(document.querySelector("[data-template-lead]")!.getAttribute("data-lead-runs"), "elsewhere");
  assert.equal(document.querySelector<HTMLInputElement>('input[name="template-seat"]:checked')!.parentElement!.textContent!.startsWith("Give it to @product-cmo"), true, "the lead that runs this template is the default seat");
  await act(async () => again.unmount());
  leadInstances["lead-1"] = { template_id: "growth", version: "2.0.0", project_id: "project-1" };
  again = await pickGrowth();
  assert.equal(document.querySelector("[data-template-lead]")!.getAttribute("data-lead-runs"), "here");
  assert.equal(document.querySelector('input[name="template-seat"]'), null);
  assert.match(document.querySelector("[data-template-lead]")!.textContent!, /@product-cmo leads Product and already runs CMO 2\.0\.0 here\./);
  assert.equal(document.querySelector("[data-template-open-lead]")!.getAttribute("href"), "/org/or-1");
  assert.equal(document.querySelector("[data-template-inputs]"), null, "nothing is asked when there is nothing to hire");
  assert.equal([...document.querySelectorAll("button")].some((b) => b.textContent === "Propose the hire"), false, "no hire button when there is nothing to hire");
  await act(async () => again.unmount());
  closeDomWindow(dom);
}

test("the mounted hire flow preserves manual drafts and never creates a template role directly", verifyHireFlow, 60_000);
