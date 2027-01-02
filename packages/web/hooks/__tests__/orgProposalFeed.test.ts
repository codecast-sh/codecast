import { beforeEach, expect, test } from "bun:test";
import { selectList } from "../useSyncOrgProposals";
import { useInboxStore } from "../../store/inboxStore";

const changes = () => Object.keys(useInboxStore.getState().orgProposalChanges as Record<string, unknown>).sort();
const change = (id: string, proposal_id: string) => ({ _id: id, proposal_id, seq: 1, kind: "retire", status: "proposed" });

beforeEach(() => useInboxStore.setState({ orgProposalChanges: {} } as any));

test("the list alone puts an open proposal's changes in the store, and says nothing about a settled one's", () => {
  selectList({ proposals: [{ _id: "p1", status: "open", changes: [change("c1", "p1"), change("c2", "p1")] }, { _id: "p2", status: "open", changes: [change("d1", "p2")] }] });
  expect(changes()).toEqual(["c1", "c2", "d1"]);
  const rows = selectList({ proposals: [{ _id: "p1", status: "open", changes: [change("c1", "p1")] }, { _id: "p2", status: "resolved" }] });
  expect(changes()).toEqual(["c1", "d1"]);
  expect(rows!.every((r) => !("changes" in r))).toBe(true);
});

test("a refusal is not an empty list", () => {
  selectList({ proposals: [{ _id: "p1", status: "open", changes: [change("c1", "p1")] }] });
  expect(selectList(null)).toBeUndefined();
  expect(changes()).toEqual(["c1"]);
});
