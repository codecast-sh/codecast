// Starting a priority's orchestrator paints which session the priority names, on the priority itself
// (store createSession), so its goal line stops offering Start at once and offline.
import { beforeEach, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { makeDispatchBinding } from "../dispatchBinding";
import { orchestratorIs, sayIfStartUnlinked } from "../priorityStartLink";

const REAL = "jd7realrealrealrealrealrealreal1";
const row = { _id: "p7", short_id: "pri-7", title: "Launch the beta", workspace: "user:me", status: "active", mine: true, items: [], counts: {} };
const st = () => useInboxStore.getState() as any;
const start = { priority: "pri-7", orchestrator: true };
const create = (session_id: string) => st().createSession({ agent_type: "claude_code", session_id, ...start }).catch(() => {});
const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  useInboxStore.setState({ sessions: {}, conversations: {}, pending: {}, priorities: { p7: { ...row } }, priorityDetails: {} } as any);
  st()._setDispatch(async () => new Promise(() => {}));
});

test("the priority names the session at once, and the real one once it has its id; a second start leaves it", () => {
  void create("stub1");
  expect(st().priorities.p7.session_id).toBe("stub1");
  void create("stub2");
  expect(st().priorities.p7.session_id).toBe("stub1");
  st()._rekeySession("stub1", REAL);
  expect(st().priorities.p7.session_id).toBe(REAL);
  // Until the server's word on it, whether it holds is unknown.
  expect(orchestratorIs(st(), "pri-7", REAL)).toBeUndefined();
});

test("a push from before the server had the start does not bring Start back", () => {
  void create("stub1");
  st().syncTable("priorities", [{ ...row, summary: "moved" }]);
  expect(st().priorities.p7).toMatchObject({ session_id: "stub1", summary: "moved" });
});

test("an ordinary start on the priority paints nothing", () => {
  void st().createSession({ agent_type: "claude_code", session_id: "stub1", priority: "pri-7" }).catch(() => {});
  expect(st().priorities.p7.session_id).toBeUndefined();
});

test("of two starts on a personal priority, both filed under it, only the one that is not its orchestrator is told", async () => {
  useInboxStore.setState({
    priorities: { p7: { ...row, session_id: "s1" } },
    sessions: { s1: { _id: "s1", priority_id: "p7", is_private: true }, s2: { _id: "s2", priority_id: "p7", is_private: true } },
  } as any);
  const said: string[] = [];
  for (const id of ["s1", "s2"]) await sayIfStartUnlinked(Promise.resolve(id), start, (m) => said.push(`${id}: ${m}`));
  await tick();
  expect(said).toEqual(["s2: pri-7 already has an orchestrator or is closed, so this is an ordinary private session"]);
});

test("the server's answer after the create stands: another device's start won, so this session is told it is ordinary", async () => {
  st()._setDispatch(makeDispatchBinding(async () => ({ __syncAckV1: [], result: REAL })));
  await create("stub1");
  st()._rekeySession("stub1", REAL);
  st().syncTable("priorities", [{ ...row, session_id: "jd7otherotherotherotherotherother" }]);
  expect(st().priorities.p7.session_id).toBe("jd7otherotherotherotherotherother");
  expect(orchestratorIs(st(), "pri-7", REAL)).toBe(false);
});
