// The compact decision card's markup, frozen across its container/view split
// (heroFly/ARCHITECTURE.md section 3 item 10). The snapshot was written
// against the card before DecisionCompactCardView existed. The container reads
// the session, task and stack from a substituted store; the view takes the same
// facts as props and must draw the same bytes.

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConvexProvider } from "convex/react";
import { MemoryRouter } from "react-router";
import { mockInboxStore } from "../__tests__/mockInboxStore";
import type { SessionDecisionItem } from "../../store/inboxStore";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";

process.env.TZ = "UTC";
const NOW = Date.UTC(2026, 8, 30, 18, 0);
Date.now = () => NOW;
const MIN = 60_000;

const readState = mockInboxStore(() => ({
  sessions: { "hero-c1": { _id: "hero-c1", title: "Webhook retry rewrite", project_path: "/Users/me/src/api" } },
  tasks: { "hero-t1": { _id: "hero-t1", short_id: "ct-hero1", title: "Retry" } },
  decisionStacks: { "hero-s1": { _id: "hero-s1", short_id: "ds-hero1", title: "Launch calls" } },
  messages: {},
}), {
  useTrackedStore: () => readState(),
});

const { DecisionCompactCard, DecisionCompactCardView } = await import("./DecisionCompactCard");

const convex = offlineConvexClient("https://example.convex.cloud");

const base: SessionDecisionItem = {
  _id: "hero-dec1",
  conversation_id: "hero-c1",
  session_id: "s1",
  question: "Ship the retry ladder behind a flag or straight to everyone?",
  options: [
    { label: "Behind a flag", meaning: "Roll out to 5% first" },
    { label: "Everyone", meaning: "Ship it now" },
  ] as any,
  blocking: true,
  status: "pending",
  created_at: NOW - 12 * MIN,
};

const cases: [string, SessionDecisionItem, Record<string, unknown>?][] = [
  ["pending single, blocking", base],
  ["advisory, human-only category, context, short id", { ...base, _id: "hero-dec2", short_id: "dc-hero2", blocking: false, category: "billing", context_md: "The **old** path drops 3% of webhooks.\n\nA flag costs a day." } as any],
  ["task, station, stack, role holder, recommendation", { ...base, _id: "hero-dec3", task_id: "hero-t1", station: "review", stack_id: "hero-s1", holder: { kind: "role", id: "r1" }, hops: [{ recommendation: 1 }], category: "unknown" } as any],
  ["unknown task id, hidden task", { ...base, _id: "hero-dec4", task_id: "hero-tx" } as any, { showTask: false }],
  ["unknown task id shown", { ...base, _id: "hero-dec5", task_id: "hero-tx" } as any],
  ["multi, selected, cta", { ...base, _id: "hero-dec6", kind: "multi" } as any, { selected: true, onToggleSelect: () => {}, cta: true }],
  ["rank, keys", { ...base, _id: "hero-dec7", kind: "rank" } as any, { keys: true }],
  ["form", { ...base, _id: "hero-dec8", kind: "form" } as any],
  ["answered", { ...base, _id: "hero-dec9", status: "answered", answer_index: 1 }],
  ["unknown session", { ...base, _id: "hero-dec10", conversation_id: "hero-cx", session_title: "Fallback title" } as any],
];

const wrap = (node: React.ReactNode) =>
  renderToStaticMarkup(<ConvexProvider client={convex}><MemoryRouter>{node}</MemoryRouter></ConvexProvider>);

describe("DecisionCompactCard", () => {
  for (const [name, decision, props] of cases) {
    test(name, () => {
      expect(wrap(<DecisionCompactCard decision={decision} {...props} />)).toMatchSnapshot();
    });
  }
});

// The view, fed the same facts the container reads, draws the same bytes.
describe("DecisionCompactCardView", () => {
  const st = readState();
  for (const [name, decision, props] of cases) {
    test(name, () => {
      const view = (
        <DecisionCompactCardView
          decision={decision}
          session={st.sessions[decision.conversation_id]}
          task={decision.task_id ? st.tasks[decision.task_id] : undefined}
          stack={decision.stack_id ? st.decisionStacks[decision.stack_id] : undefined}
          now={NOW}
          onAnswer={() => {}}
          onDismiss={() => {}}
          onJumpToAsk={() => {}}
          {...props}
        />
      );
      expect(wrap(view)).toBe(wrap(<DecisionCompactCard decision={decision} {...props} />));
    });
  }
});

// A change card (LE11) is one row in the queue: the change, its proof and
// Ship / Revise / Drop as chips, with no question link, proof block or
// answer row of its own.
test("a change card draws as one row with its answer chips", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { CARD_DECISION_OPTIONS } = await import("@codecast/shared/contracts/changeCard");
  const card = JSON.parse(readFileSync(join(import.meta.dir, "../../../shared/contracts/__fixtures__/changeCard/card.json"), "utf-8"));
  const html = wrap(<DecisionCompactCard decision={{ ...base, _id: "hero-card", blocking: false, default_option: 2, question: "[test] change card render", options: CARD_DECISION_OPTIONS.map((o) => ({ ...o })), card } as any} keys />);
  const { JSDOM } = await import("jsdom");
  const doc = new JSDOM(html).window.document;
  const row = doc.querySelector("[data-card-row]")!;
  expect(row).toBeTruthy();
  expect(doc.querySelector(".decision-question")).toBeNull();
  expect(doc.querySelector(".cc-head > .cc-line-change")!.textContent).toBe(card.change);
  expect(row.textContent).toContain("4 of 4 cases fixed");
  expect(Array.from(row.querySelectorAll("[data-verdict]")).map((b) => b.getAttribute("data-verdict"))).toEqual(["ship", "revise", "drop"]);
  expect(row.querySelector("[data-verdict=drop]")!.className).toContain("is-taken");
  expect(doc.querySelector("[data-cc-course]")).toBeNull();
  expect(doc.querySelector("[data-card-question]")!.textContent).toBe("[test] change card render");
  // The row's head: the change, then one dim line, the cause's title and
  // when it was asked. The task, the goal and the line gate wait on the
  // decision page, and an advisory card says its course beside the chips.
  expect(doc.querySelector("[data-card-cause]")!.textContent).toMatch(new RegExp(`^${card.cause.title} · asked `));
  expect(doc.querySelector("[data-card-goal]")).toBeNull();
  expect(doc.querySelector(".cc-head")!.textContent).not.toContain("advisory");
  // Risk always reads at the end of the proof line.
  expect(row.querySelector("[data-cc-line-risk]")!.textContent).toBe("Low risk");
  // The advisory course is said beside the chips, not left to a check mark.
  expect(row.querySelector("[data-cc-course-short]")!.textContent).toBe("Agent goes with Drop unless you pick");
  // One id on the row: the task chip; the open link is the arrow alone.
  const open = doc.querySelector(`a[aria-label="Open the decision"]`)!;
  expect(open.textContent).toBe("");
});

// On the line (LE13) a card is the queue's card: the same head (change,
// then one cause line), then one before and after, then the proof row.
test("a line card draws the queue's head, then its example and proof", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { CARD_DECISION_OPTIONS } = await import("@codecast/shared/contracts/changeCard");
  const card = JSON.parse(readFileSync(join(import.meta.dir, "../../../shared/contracts/__fixtures__/changeCard/card.json"), "utf-8"));
  const html = wrap(<DecisionCompactCard decision={{ ...base, _id: "line-card", blocking: true, question: "[test] change card render", options: CARD_DECISION_OPTIONS.map((o) => ({ ...o })), card } as any} line />);
  const { JSDOM } = await import("jsdom");
  const doc = new JSDOM(html).window.document;
  const head = doc.querySelector(".cc-head")!;
  expect(head.firstElementChild!.textContent).toBe(card.change);
  // One cause line under the change; the goal waits on the decision page.
  expect(head.querySelector("[data-card-cause]")!.textContent).toMatch(new RegExp(`^${card.cause.title} · asked `));
  expect(head.querySelector("[data-card-goal]")).toBeNull();
  expect(doc.querySelector("[data-cc-line-example]")).not.toBeNull();
  expect(doc.querySelector("[data-goal-chip]")).toBeNull();
  expect(doc.querySelector(`a[aria-label="Open the decision"]`)).toBeNull();
});

test("a folded line card is its change and its proof, with no cause and no answers", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { CARD_DECISION_OPTIONS } = await import("@codecast/shared/contracts/changeCard");
  const card = JSON.parse(readFileSync(join(import.meta.dir, "../../../shared/contracts/__fixtures__/changeCard/card.json"), "utf-8"));
  const html = wrap(<DecisionCompactCard decision={{ ...base, _id: "line-card", blocking: true, question: "[test] change card render", options: CARD_DECISION_OPTIONS.map((o) => ({ ...o })), card } as any} line folded />);
  const { JSDOM } = await import("jsdom");
  const doc = new JSDOM(html).window.document;
  expect(doc.querySelector(".cc-head.is-folded .cc-line-change")!.textContent).toBe(card.change);
  expect(doc.querySelector(".cc-cause")).toBeNull();
  expect(doc.querySelector("[data-cc-line-example]")).toBeNull();
  expect(doc.querySelector(".cc-verdicts")).toBeNull();
  expect(doc.querySelector("[data-cc-proof-dots]")).not.toBeNull();
});

// A decision whose words live only in its attached document (sd-4198 asked that way) drew as a bare question.
describe("DecisionCompactCardView body", () => {
  const view = (decision: SessionDecisionItem, extra: Record<string, unknown> = {}) => wrap(
    <DecisionCompactCardView decision={decision} now={NOW} onAnswer={() => {}} onDismiss={() => {}} onJumpToAsk={() => {}} {...extra} />,
  );
  const doc = "work_state: build\n- **Seen here:** the rebase changed nothing.\n\n```conversation\n{\"thread\":[]}\n```\n\nhttps://codecast.sh/a/Df6nLauldgsL";

  test("previews the attached document as plain lines, with the way to read the rest", () => {
    const html = view(base, { docContent: doc });
    expect(html).toContain("data-decision-context");
    expect(html).toContain("• Seen here: the rebase changed nothing.");
    expect(html).not.toContain("work_state");
    expect(html).not.toContain("thread");
    expect(html).not.toContain("Df6nLauldgsL");
    // The fence and the page are left out of the preview, so the toggle shows though the lines fit.
    expect(html).toContain("Read the whole decision");
  });

  test("embedded in a run's band it draws no box and no asker row", () => {
    const html = view({ ...base, short_id: "sd-9" } as any, { embedded: true, session: { title: "Webhook retry rewrite" } });
    expect(html).toContain("data-embedded");
    expect(html).toContain('class="decision-card transition-colors ');
    expect(html).not.toContain("Webhook retry rewrite");
    expect(html).toContain(base.question);
  });
});

// ct-110968: a card still with its readers answers in the queue for the people it asks, marked as still checked,
// and for nobody else.
test("a card with its readers has working answers for its asked person only, and says it is still checked", async () => {
  const { JSDOM } = await import("jsdom");
  const checking = { ...base, _id: "hero-checking", status: "checking", asked_user_ids: ["users_me"] } as any;
  const answers: unknown[] = [];
  const draw = (meId: string) => new JSDOM(wrap(
    <DecisionCompactCardView decision={checking} meId={meId} now={NOW} onAnswer={(i) => answers.push(i)} onDismiss={() => {}} onJumpToAsk={() => {}} />,
  )).window.document;
  const optionButtons = (doc: Document) => Array.from(doc.querySelectorAll("button")).filter((b) => /Behind a flag|Everyone/.test(b.textContent ?? ""));
  const mine = draw("users_me");
  expect(optionButtons(mine).length).toBeGreaterThan(0);
  expect(mine.body.textContent?.toLowerCase()).toContain("with its readers");
  const theirs = draw("users_other");
  expect(optionButtons(theirs)).toHaveLength(0);
  expect(theirs.body.textContent?.toLowerCase()).toContain("with its readers");
});
