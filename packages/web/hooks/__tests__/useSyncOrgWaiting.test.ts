import { beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { applyOrgWaitingPayload, orgWaitingFeedOn } from "../useSyncOrgWaiting";
import { workspaceRows } from "../useWorkspaceCollection";

const T = "team:t1";
const U = "user:u1";
const row = (id: string, workspace: string, user = "u2") => ({ _id: id, workspace, waits_on: { via: "owners", user_ids: [user], role_id: null } });
const session = (id: string) => ({ _id: id, title: `session ${id}`, user_id: "u2", updated_at: 1, message_count: 3 });
const held = () => Object.keys(useInboxStore.getState().orgWaiting ?? {}).sort();

describe("applyOrgWaitingPayload", () => {
  beforeEach(() => {
    useInboxStore.setState({ orgWaiting: {}, sessions: {} } as any);
  });

  test("session rows land in sessions and the waiting rows in orgWaiting", () => {
    expect(applyOrgWaitingPayload({ workspace: T, rows: [row("a", T)], sessions: [session("a")] })).toBe(true);
    expect(held()).toEqual(["a"]);
    expect((useInboxStore.getState().sessions as any).a.title).toBe("session a");
    expect((useInboxStore.getState().orgWaiting as any).a.waits_on).toEqual({ via: "owners", user_ids: ["u2"], role_id: null });
  });

  test("an answer prunes its own workspace's absent rows and spares the others", () => {
    applyOrgWaitingPayload({ workspace: T, rows: [row("a", T), row("b", T)], sessions: [] });
    applyOrgWaitingPayload({ workspace: U, rows: [row("c", U)], sessions: [] });
    applyOrgWaitingPayload({ workspace: T, rows: [row("b", T)], sessions: [] });
    expect(held()).toEqual(["b", "c"]);
    const coll = useInboxStore.getState().orgWaiting as any;
    expect(workspaceRows("orgWaiting", coll, T).map((r: any) => r._id)).toEqual(["b"]);
    expect(workspaceRows("orgWaiting", coll, U).map((r: any) => r._id)).toEqual(["c"]);
  });

  test("a session that stops waiting and waits again comes back", () => {
    applyOrgWaitingPayload({ workspace: T, rows: [row("a", T)], sessions: [] });
    applyOrgWaitingPayload({ workspace: T, rows: [], sessions: [] });
    expect(held()).toEqual([]);
    applyOrgWaitingPayload({ workspace: T, rows: [row("a", T, "u3")], sessions: [] });
    expect(held()).toEqual(["a"]);
    expect((useInboxStore.getState().orgWaiting as any).a.waits_on.user_ids).toEqual(["u3"]);
  });

  test("a refusal or a malformed answer applies nothing", () => {
    applyOrgWaitingPayload({ workspace: T, rows: [row("a", T)], sessions: [] });
    expect(applyOrgWaitingPayload(null)).toBe(false);
    expect(applyOrgWaitingPayload({ rows: [] })).toBe(false);
    expect(held()).toEqual(["a"]);
  });
});

describe("orgWaitingFeedOn", () => {
  test("only the Everyone scope subscribes; the team board and Mine never do", () => {
    expect(orgWaitingFeedOn("everyone")).toBe(true);
    expect(orgWaitingFeedOn("team")).toBe(false);
    expect(orgWaitingFeedOn("mine")).toBe(false);
    expect(orgWaitingFeedOn(undefined)).toBe(false);
  });
});
