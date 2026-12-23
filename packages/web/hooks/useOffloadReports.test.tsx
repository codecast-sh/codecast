import { expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

const report = { device_id: "mac", received_at: 200, background_sessions: [] };
let answer: typeof report | null | undefined;
let rows = [{ ...report, received_at: 100, background_sessions: ["local"] }];
const sync = { ...await import("./useSyncCollection") };
const collection = { ...await import("./useCollectionRows") };
mock.module("./useSyncCollection", () => ({
  ...sync,
  useSyncCollection: () => ({ ready: answer !== undefined, data: answer }),
}));
mock.module("./useCollectionRows", () => ({ ...collection, useCollectionRows: () => rows }));
const { useOffloadReports } = await import("./useResourceMonitor");

function Probe() {
  const { reports, pending } = useOffloadReports("mac");
  return <span>{pending ? "waiting" : "ready"} {reports[0]?.background_sessions?.join(",")}</span>;
}

test("the linked machine waits for its report in the store and keeps local priority changes", () => {
  const read = () => renderToStaticMarkup(<Probe />);
  expect(read()).toContain("waiting local");
  answer = report;
  expect(read()).toContain("waiting local");
  rows = [{ ...report, background_sessions: ["priority"] }];
  expect(read()).toContain("ready priority");
  answer = null;
  expect(read()).toContain("ready priority");
});
