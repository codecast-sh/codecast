// A run listed in the pipeline's drawer opens the run, and the change it names opens the change (docs/architecture/changes.md CH13).
// Run: cd packages/web && bun test components/line/pipeline/__tests__/PipelineDrawer.runs.test.tsx
import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { Runs } from "../PipelineDrawer";

const run = (over: object) => ({ _id: "r1", status: "failed", created_at: 1, task_title: "A task", task_short_id: "ct-7", ...over }) as any;
const hrefs = (r: object) => [...renderToStaticMarkup(<MemoryRouter><Runs title="Recent" rows={[{ run: run(r), at: 1 }]} now={2} /></MemoryRouter>).matchAll(/href="([^"]+)"/g)].map((m) => m[1]);

test("a run opens itself, and the change it names opens the change", () => {
  expect(hrefs({ change_short_id: "chg-4", change_title: "Keep drafts" })).toEqual(["/workflows/runs/r1", "/changes/chg-4"]);
  expect(hrefs({})).toEqual(["/workflows/runs/r1"]);
});
