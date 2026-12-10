// PROBE
import { expect, test } from "bun:test";
import { describeFailures, fixtureId, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";

const TASK_ID = fixtureId("heldtask");
const asked: string[] = [];
const answers = new Proxy({} as Record<string, unknown>, {
  has: (_t, name: string) => { asked.push(name); return false; },
  get: () => undefined,
});
const { mountPage } = installDom(`https://app.test/tasks/${TASK_ID}`);
const backend = await installMissingBackend({ answers });
await seedViewer();
const { default: TaskDetailPage } = await import("../../../app/tasks/[id]/page");

test("probe", async () => {
  const page = await mountPage(`/tasks/${TASK_ID}`, { "tasks/:id": <TaskDetailPage /> });
  console.log([...new Set(asked)].sort().join("\n"));
  console.log("FAIL:", describeFailures(page));
  console.log("TEXT:", page.text().slice(0, 500));
  await page.unmount();
}, 120_000);
