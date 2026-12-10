// ct-108163: the review-verdict chip under the station strip is drawn as a
// bordered pill like the links beside it (held · sd-N, the hand), so a person
// clicks it. It must lead somewhere: to the decision the verdict waits on, or
// to the review itself. A bare <span> with the note only in a tooltip is a
// dead end.

import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";

const held = { _id: "dec1", short_id: "sd-42", task_id: "t1", status: "pending", blocking: true, question: "Approve the change?" };

const realHold = { ...(await import("../../hooks/useTaskDecisions")) };
mock.module("../../hooks/useTaskDecisions", () => ({ ...realHold, useTaskHold: () => held }));
const realWf = { ...(await import("../../hooks/useSyncWorkflows")) };
mock.module("../../hooks/useSyncWorkflows", () => ({ ...realWf, useWorkflowRun: () => undefined, useRunWorkflow: () => undefined }));
const realForks = { ...(await import("../../hooks/useLineForks")) };
mock.module("../../hooks/useLineForks", () => ({ ...realForks, useLineForks: () => [] }));

const { StationStrip } = await import("./StationStrip");

test("the review-verdict chip on a held task is clickable and leads somewhere", () => {
  const task = {
    _id: "t1",
    short_id: "ct-1",
    title: "Held at Decide",
    status: "in_review",
    review_verdict: { verdict: "approve", note: "Looks right; tests cover the new path." },
  } as any;
  const html = renderToStaticMarkup(
    <MemoryRouter><StationStrip task={task} /></MemoryRouter>,
  );
  const doc = new (require("jsdom").JSDOM)(html).window.document;
  // The pill beside it, held · sd-42, is a link: the harness draws links.
  expect(doc.querySelector("a[href][data-held-by='sd-42']")).not.toBeNull();
  const chip = doc.querySelector("[data-review-verdict]");
  expect(chip).not.toBeNull();
  expect(chip!.textContent).toContain("approve");
  // The chip itself, or the element wrapping it, is a link with a target or a button.
  const actionable = chip!.closest("a[href], button");
  expect(actionable).not.toBeNull();
});
