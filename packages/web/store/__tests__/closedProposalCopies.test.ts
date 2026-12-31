import "fake-indexeddb/auto";
import { stampCacheOwner } from "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { expect, it } from "bun:test";
import Dexie from "dexie";
import { CLOSED_PROPOSAL_TEXT, closeOrgProposal } from "@codecast/shared/contracts/closedProposal";
import { _reopenForTests, setHydrating, writePatchesToIDB } from "../idbCache";
import { useInboxStore } from "../inboxStore";

await _reopenForTests({ indexedDB, IDBKeyRange });
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
await stampCacheOwner();
setHydrating(false);
(useInboxStore.getState() as any)._setIDBWrite(writePatchesToIDB);

const db = () => Dexie.connections.find((d) => d.name === "codecast-store") as any;
const st = () => useInboxStore.getState() as any;
const settle = () => Bun.sleep(40);
const says = (value: unknown) => JSON.stringify(value).includes("zephyrine");
const proposal = { _id: "op_a", short_id: "op-1", title: "The zephyrine", summary_md: "The zephyrine goes", status: "open", created_at: 1, closed: [] as number[] };
const changes = [
  { _id: "c_1", proposal_id: "op_a", seq: 1, status: "skipped", change: { kind: "charter_edit", handle: "harbor", edits: [{ op: "add", line: "One zephyrine only" }] }, rationale: "The zephyrine", evidence: [{ label: "zephyrine" }], applied_note: "zephyrine", risk: "zephyrine" },
  { _id: "c_2", proposal_id: "op_a", seq: 2, status: "proposed", change: { kind: "retire", handle: "dock" }, rationale: "Nothing to do", evidence: [] },
];
const hold = () => { st().syncTable("orgProposals", [proposal]); st().syncTable("orgProposalChanges", changes); };
const answer = () => closeOrgProposal(proposal, changes as any[], new Set([1]), ["One zephyrine only"]);

it("a list row that says a change is closed closes the copy held from before, in memory and on disk, and no other", async () => {
  hold();
  await settle();
  expect(says(await db().orgProposalChanges.get("c_1"))).toBe(true);
  st().syncTable("orgProposals", [{ ...proposal, title: "Closed", summary_md: "Closed", closed: [1] }]);
  await settle();
  for (const row of [st().orgProposalChanges.c_1, await db().orgProposalChanges.get("c_1")]) {
    expect(says(row)).toBe(false);
    expect(row).toMatchObject({ seq: 1, status: "skipped", rationale: CLOSED_PROPOSAL_TEXT });
  }
  expect(says([st().orgProposals.op_a, await db().orgProposals.get("op_a")])).toBe(false);
  expect(st().orgProposalChanges.c_2).toEqual(changes[1]);
});

it("the server's closed changes replace a held copy whole, and the open ones bring it back", async () => {
  hold();
  st().syncTable("orgProposalChanges", answer().rows, { pruneAbsentScope: (c: any) => c?.proposal_id === "op_a" });
  await settle();
  expect(says([st().orgProposalChanges.c_1, await db().orgProposalChanges.get("c_1")])).toBe(false);
  hold();
  expect(st().orgProposalChanges.c_1).toMatchObject({ rationale: "The zephyrine", risk: "zephyrine" });
});
