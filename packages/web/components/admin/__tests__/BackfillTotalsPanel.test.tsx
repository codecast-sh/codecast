// What staff read of the backfills' dry run: the stored counts under plain names, "not started" before there is a row,
// nothing for anyone the server refuses, and no control that could start a run.
import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

const real = { ...(await import("../../../hooks/useStoredQuery")) };
let data: unknown;
mock.module("../../../hooks/useStoredQuery", () => ({ ...real, useStoredQuery: () => ({ data, live: true, error: undefined, retry: () => {} }) }));
const { BackfillTotalsPanel } = await import("../BackfillTotalsPanel");

const draw = (answer: unknown) => {
  data = answer;
  return renderToStaticMarkup(<BackfillTotalsPanel />);
};
const pagesNote = "pages named by no stamped card are not counted";

test("shows both steps' counts, the floor note and an unnamed count under its stored name", () => {
  const html = draw({
    run: { name: "ct-119743 dry run", status: "done", step: "search", attempts: 0, team: { set: 1234, scanned: 5678, novel: 9 }, search: { inserted: 4321 }, started_at: 1, updated_at: 2, finished_at: 3 },
    pagesNote,
  });
  for (const shown of ["ct-119743 dry run", "done", "Team set where there was none", "novel", pagesNote]) expect(html).toContain(shown);
  for (const n of [1234, 5678, 4321]) expect(html).toContain(n.toLocaleString());
  expect(html.indexOf("Answered decisions read")).toBeLessThan(html.indexOf("Team set where there was none"));
  expect(html).not.toContain("<button");
});

test("says not started before there is a row, and draws nothing for a refused viewer", () => {
  expect(draw({ run: null, pagesNote })).toContain("not started");
  expect(draw(null)).toBe("");
});
