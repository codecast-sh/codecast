import { afterEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";

// The new-session composer's audience chip (NewSessionAudience) stamps one
// pick on the local stub (setStubAudience) and createSessionFromStub folds it
// into the create: Only me as `private`, Summary or Full as `team_visibility`,
// Team as `team`; no pick sends nothing, so the folder rule decides. A pick
// lost on this hop would start a session the person said was theirs as the
// team's, or the other way round.

const STUB = "stubteampick1";

afterEach(() => {
  const s = useInboxStore.getState();
  const sessions = { ...s.sessions };
  delete (sessions as any)[STUB];
  useInboxStore.setState({ sessions } as any);
});

function seedStub() {
  useInboxStore.setState({
    sessions: {
      ...useInboxStore.getState().sessions,
      [STUB]: { _id: STUB, session_id: STUB, updated_at: Date.now(), agent_type: "claude_code", project_path: "/tmp/proj", message_count: 0, is_idle: true, has_pending: false } as any,
    },
  } as any);
}

async function createOpts(): Promise<any> {
  const calls: any[] = [];
  const original = useInboxStore.getState().createSession;
  useInboxStore.setState({ createSession: (async (opts: any) => { calls.push(opts); return STUB; }) as any } as any);
  try {
    await useInboxStore.getState().createSessionFromStub(STUB);
  } finally {
    useInboxStore.setState({ createSession: original } as any);
  }
  return calls[0];
}

describe("the new-session audience pick", () => {
  it("no pick sends nothing, so the folder rule decides", async () => {
    seedStub();
    const opts = await createOpts();
    expect(opts.private).toBeUndefined();
    expect(opts.team).toBeUndefined();
    expect(opts.team_visibility).toBeUndefined();
  });

  it("each step sends exactly its own field", async () => {
    seedStub();
    const sent = async (audience: any) => {
      useInboxStore.getState().setStubAudience(STUB, audience);
      const o = await createOpts();
      return { private: o.private, team_visibility: o.team_visibility, team: o.team };
    };
    expect(await sent("private")).toEqual({ private: true, team_visibility: undefined, team: undefined });
    expect(await sent("summary")).toEqual({ private: undefined, team_visibility: "summary", team: undefined });
    expect(await sent("full")).toEqual({ private: undefined, team_visibility: "full", team: undefined });
    expect(await sent("team")).toEqual({ private: undefined, team_visibility: undefined, team: true });
  });

  // Team is only offered where the folder's team has Team sessions on, so a
  // pick made in one folder must not create a Team session in another.
  it("a folder change drops a Team pick and keeps the others", async () => {
    seedStub();
    useInboxStore.getState().setStubAudience(STUB, "team");
    useInboxStore.getState().updateSessionProject(STUB, "/tmp/other");
    let o = await createOpts();
    expect({ private: o.private, team_visibility: o.team_visibility, team: o.team }).toEqual({ private: undefined, team_visibility: undefined, team: undefined });

    useInboxStore.getState().setStubAudience(STUB, "private");
    useInboxStore.getState().updateSessionProject(STUB, "/tmp/third");
    o = await createOpts();
    expect(o.private).toBe(true);

    useInboxStore.getState().setStubAudience(STUB, "team");
    useInboxStore.getState().updateSessionProject(STUB, "/tmp/third");
    o = await createOpts();
    expect(o.team).toBe(true);
  });
});
