// A CHANGE HELD AT A TEAM DECISION IS ANSWERABLE ON ITS TASK PAGE, OPENED DIRECTLY (ct-108164).
//
// The miss (replay rp-37963): an approver opened a change task held at its
// Decide station (ct-108120, decision sd-6137) and the page drew no decision
// card, so they went through the verdict chip and its "Decide" link to
// /decisions/sd-6137 to press Approve merge. TaskDecisions draws whatever
// pending decision rows the store's sessionDecisions holds for the task, but on
// a task page opened directly no feeder brings a team-routed decision on a
// change task: the viewer's queue (sessionDecisions.listForUser) holds only
// decisions asked of them, the line feed (listOpenForLines) holds only
// problems' and trials' decisions, and the team's list (decisionTeamList.
// listForTeam) is subscribed only while the Decisions page is open.
//
// The page mounts in the dashboard shell over a fake backend that answers each
// decision read the way the server does for this case: the queue and the line
// feed leave the decision out, the team's list includes it, and any other
// decision read the page may come to subscribe (a task-scoped one, say) returns
// it, since the viewer may read it. If a fix widens a server query instead,
// change that query's answer here to match the server, with a convex test
// beside it.
//
// The control test mounts the same page with the decision in the viewer's own
// queue: the card is drawn, so the first test fails because the row never
// reaches the page, not because the page cannot draw it.
// Run: cd packages/web && bun test --isolate components/decisions/__tests__/taskPageHeldDecision.mount.test.tsx
import { expect, test } from "bun:test";
import { describeFailures, fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../test-helpers/missingBackend";

const TASK_ID = fixtureId("heldtask");
const DECISION_ID = fixtureId("helddecision");
const ASKER_ID = fixtureId("otherengineer");
const now = Date.now();

const task = {
  _id: TASK_ID,
  short_id: "ct-108120",
  title: "Add Armen to the engineers who can approve prompt changes",
  description: "A change run through the Change flow (change).",
  status: "in_review",
  priority: "medium",
  task_type: "task",
  creator_id: ASKER_ID,
  team_id: TEAM_ID,
  workspace: `team:${TEAM_ID}`,
  created_at: now - 900_000,
  updated_at: now - 60_000,
  comments: [],
};

const decision = (inQueue: boolean) => ({
  _id: DECISION_ID,
  short_id: "sd-6137",
  conversation_id: fixtureId("askerconv"),
  session_id: "s-asker",
  user_id: ASKER_ID,
  team_id: TEAM_ID,
  task_id: TASK_ID,
  workflow_run_id: fixtureId("changerun"),
  station: "Decide",
  question: "Land adding Armen to the engineers list?",
  options: [
    { label: "Approve merge", description: "Merges it; it goes live with the next deploy" },
    { label: "Revise", description: "Your note goes to the session that made it" },
    { label: "Drop", description: "Closes it without merging" },
  ],
  blocking: true,
  status: "pending",
  category: "review",
  in_queue: inQueue,
  created_at: now - 300_000,
  updated_at: now - 300_000,
});

// Which decision is in the viewer's own queue: none in the miss, this one in the control.
let inViewerQueue = false;
const answers = new Proxy({} as Record<string, unknown>, {
  has: (_t, name) => typeof name === "string" && (name === "taskMining:webGetTaskDetail" || /ecision/.test(name)),
  get: (_t, name) => {
    if (name === "taskMining:webGetTaskDetail") return task;
    if (name === "sessionDecisions:listForUser") return inViewerQueue ? [decision(true)] : [];
    if (name === "sessionDecisions:listOpenForLines") return []; // problems' and trials' decisions only
    if (name === "decisionTeamList:listForTeam") return []; // leaves a run's decisions to the other feeds
    if (name === "decisionThread:myThreads") return [];
    return [decision(false)]; // decisionTaskList:listForTask, or any other decision read scoped to this task
  },
});

const { mountPage } = installDom(`https://app.test/tasks/${TASK_ID}`);
await installMissingBackend({ answers });
await seedViewer();
const { useInboxStore } = await import("../../../store/inboxStore");
const { default: TaskDetailPage } = await import("../../../app/tasks/[id]/page");

async function openTaskPage() {
  useInboxStore.setState({ sessionDecisions: {} } as any);
  const page = await mountPage(`/tasks/${TASK_ID}`, { "tasks/:id": <TaskDetailPage /> });
  const approve = () => Array.from(page.container.querySelectorAll("button")).find((b) => /Approve merge/.test(b.textContent ?? ""));
  await page.waitFor(() => !!approve(), 3_000);
  return { page, approve };
}

test("a change held at a team decision shows the decision, with Approve merge, on its task page opened directly", async () => {
  inViewerQueue = false;
  const { page, approve } = await openTaskPage();
  try {
    expect(describeFailures(page)).toBe("");
    expect(page.text()).toContain(task.title);
    expect(approve()).toBeTruthy();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("control: the same decision in the viewer's own queue is drawn on the task page", async () => {
  inViewerQueue = true;
  const { page, approve } = await openTaskPage();
  try {
    expect(describeFailures(page)).toBe("");
    expect(page.text()).toContain(task.title);
    expect(approve()).toBeTruthy();
  } finally {
    await page.unmount();
  }
}, 120_000);

test("the page's pointers bring the card into view, and Approve merge answers it on the task page", async () => {
  inViewerQueue = false;
  const { focusDecisionCard } = await import("../../../lib/decisionLinks");
  const { page, approve } = await openTaskPage();
  try {
    expect(focusDecisionCard("sd-6137")).toBe(true);
    expect(page.container.querySelector("[data-decision-card-focused]")).toBeTruthy();
    expect(focusDecisionCard("sd-1")).toBe(false);
    approve()!.click();
    await page.waitFor(() => useInboxStore.getState().sessionDecisions[DECISION_ID]?.status === "answered", 3_000);
    expect(useInboxStore.getState().sessionDecisions[DECISION_ID]?.answer_index).toBe(0);
    expect(window.location.pathname).toBe(`/tasks/${TASK_ID}`);
  } finally {
    await page.unmount();
  }
}, 120_000);
