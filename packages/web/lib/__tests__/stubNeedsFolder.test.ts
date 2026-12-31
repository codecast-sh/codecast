import { expect, test } from "bun:test";
import { folderPickUnblocks, stubNeedsFolder } from "../stubNeedsFolder";

// Run: bun test lib/__tests__/stubNeedsFolder.test.ts
const STUB = "stubabcdefghijklmnopqr";
const REAL = "jx70000000000000000000000realrow"; // 32 chars => a Convex id
const state = (row: Record<string, unknown>, extra: { creating?: boolean; pending?: Array<{ _isFailed?: boolean }> } = {}) => ({
  sessions: { [STUB]: { _id: STUB, agent_type: "claude_code", ...row } },
  conversations: {},
  pendingSessionCreates: extra.creating ? { [STUB]: Promise.resolve(REAL) } : {},
  pendingMessages: extra.pending ? { [STUB]: extra.pending } : {},
});

test("the row rule: a folderless stub needs a folder; a created session, a fork or the hosted assistant does not", () => {
  expect(stubNeedsFolder(STUB, { agent_type: "claude_code" })).toBe(true);
  expect(stubNeedsFolder(STUB, { agent_type: "claude_code", project_path: "/x" })).toBe(false);
  expect(stubNeedsFolder(REAL, { agent_type: "claude_code" })).toBe(false);
  expect(stubNeedsFolder(STUB, { agent_type: "claude_code", forked_from: "jx7parent" })).toBe(false);
  expect(stubNeedsFolder(STUB, { agent_type: "codecast" })).toBe(false);
  // A priority's orchestrator runs in no folder either.
  expect(stubNeedsFolder(STUB, { agent_type: "claude_code", _start: { orchestrator: true } })).toBe(false);
});

test("a new session nobody has sent from yet is held for a folder", () => {
  expect(folderPickUnblocks(state({}), STUB)).toBe(true);
});

test("a session stranded by a refused first send (its bubble failed) is held, so the pickers show", () => {
  expect(folderPickUnblocks(state({}, { pending: [{ _isFailed: true }] }), STUB)).toBe(true);
});

// spawnSessionWithPrompt creates a folderless session on purpose: picking a
// folder there would change nothing, so neither state holds it.
test("a folderless spawn whose create is in flight is not held", () => {
  expect(folderPickUnblocks(state({}, { creating: true, pending: [{}] }), STUB)).toBe(false);
});

test("a folderless spawn whose create parked offline (first message still waiting) is not held", () => {
  expect(folderPickUnblocks(state({}, { pending: [{}] }), STUB)).toBe(false);
});
