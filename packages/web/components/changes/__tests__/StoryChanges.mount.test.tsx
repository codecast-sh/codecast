// A story of the daily edition links the code changes whose commits it covers (docs/architecture/changes.md CH13).
// Run: cd packages/web && bun test --isolate components/changes/__tests__/StoryChanges.mount.test.tsx
import { expect, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../test-helpers/missingBackend";
import { changeRow } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/edition");
await installMissingBackend();
await seedViewer();
await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { StoryChanges } = await import("../StoryChanges");

test("each change once, whichever of its commits the story names, and nothing for a commit no change holds", async () => {
  const landed = (n: number, ...shas: string[]) => changeRow(n, { workspace: `team:${TEAM_ID}`, landed_at: 1, landed_sha: shas[0], landed_shas: shas });
  const rows = [landed(1, "aaaaaaa111", "bbbbbbb111"), landed(2, "ccccccc111"), landed(3, "ddddddd111")];
  useInboxStore.setState({ codeChanges: Object.fromEntries(rows.map((r) => [r._id, r])) } as any);
  const page = await mountSurface(<MemoryRouter><StoryChanges story={{ repository: "Acme/App", commit_shas: ["aaaaaaa111", "bbbbbbb111", "ccccccc111", "eeeeeee111"] }} /></MemoryRouter>);
  expect(describeFailures(page)).toBe("");
  expect([...page.container.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/changes/chg-1", "/changes/chg-2"]);
  await page.unmount();
});
