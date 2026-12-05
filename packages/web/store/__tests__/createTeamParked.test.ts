import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// ct-105925: a team create made while dispatch is unbound is parked in the
// outbox, not failed. It delivers when the binding returns, and the server
// de-duplicates only by client_key. So the create must not give up while the
// entry is still parked: discarding the stub and rejecting tells the setup
// flow the create failed, sends the person back to the naming step, and a
// retry mints a second team when the parked create drains.

const serverId = (seed: string) => seed.padEnd(32, "0").slice(0, 32);
const OLD_TEAM = serverId("teamold");
const NEW_TEAM = serverId("teamnew");

const realSetTimeout = globalThis.setTimeout;
const realTick = (ms: number) => new Promise((r) => realSetTimeout(r, ms));

describe("createTeam while dispatch is unbound (parked)", () => {
  let enqueued: any[];
  beforeEach(() => {
    enqueued = [];
    const store = useInboxStore.getState() as any;
    // An outbox is installed but no dispatch binding: the state between
    // clearProtectedInboxMemory and the dispatch self-heal tick.
    store._setOutbox((entry: any) => { enqueued.push(entry); }, () => {}, async () => []);
    useInboxStore.setState({
      teams: [{ _id: OLD_TEAM, name: "Old", role: "member", memberCount: 3 }],
      clientState: { ui: { active_team_id: OLD_TEAM } },
      pending: {},
    } as any);
    // Compress time: every timer the store arms fires on the next turn, so
    // the create's wait for the echo (15s on the base) elapses in real ms.
    (globalThis as any).setTimeout = ((fn: (...a: any[]) => void, _ms?: number, ...a: any[]) =>
      realSetTimeout(fn, 0, ...a)) as any;
  });

  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
    (useInboxStore.getState() as any)._setOutbox(null, null, null);
  });

  it("keeps the stub and does not reject after the echo wait elapses; resolves when the parked create is delivered", async () => {
    let outcome: { kind: "resolved"; id: string } | { kind: "rejected"; error: unknown } | null = null;
    const p = useInboxStore.getState().createTeam({ name: "Rocket" });
    p.then((id) => { outcome = { kind: "resolved", id }; }, (error) => { outcome = { kind: "rejected", error }; });

    const stubId = String(
      useInboxStore.getState().teams.find((t: any) => String(t._id).startsWith("team-stub-"))?._id,
    );
    expect(stubId.startsWith("team-stub-")).toBe(true);
    await realTick(0);
    expect(enqueued.map((e) => e.key ?? e.action)).toContain("dispatchCreateTeam");

    // Well past the 60 x 250ms poll on the base, with no binding yet.
    await realTick(300);

    expect(outcome as any).toBeNull();
    const s = useInboxStore.getState();
    expect(s.teams.some((t: any) => t._id === stubId)).toBe(true);
    expect(s.clientState.ui?.active_team_id).toBe(stubId);

    // The binding returns, the parked entry drains, and getUserTeams echoes
    // the server row carrying the stub's client_key.
    useInboxStore.getState().syncTable("teams", [
      { _id: OLD_TEAM, name: "Old", role: "member" },
      { _id: NEW_TEAM, name: "Rocket", role: "admin", client_key: stubId },
    ]);
    await realTick(50);
    expect(outcome as any).toEqual({ kind: "resolved", id: NEW_TEAM });
  });
});
