import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore, chatReactionStubId } from "../inboxStore";
import { chatReactionSyncOpts } from "../../lib/ingestChatPage";

// syncTable commits a collection as a frozen whole, and mutative's commit does
// not look inside a frozen value. So a transform reads the table it is handed
// and returns a replacement; it never writes into the table, and never copies
// draft[field], whose rows are drafts revoked once the sync ends.

const serverId = (seed: string) => seed.padEnd(32, "0").slice(0, 32);
const ME = serverId("userme");
const A = serverId("rowa");
const B = serverId("rowb");
const row = (id: string, name: string) => ({ _id: id, name, team_id: "t1", created_at: 1, updated_at: 1 });

beforeEach(() => {
  useInboxStore.setState({
    chatChannels: {},
    chatReads: {},
    chatReactions: {},
    callList: {},
    pending: {},
    currentUser: { _id: ME },
  } as any);
});

describe("a collection transform", () => {
  it("commits the replacement it returns, frozen and readable", () => {
    const s = useInboxStore.getState();
    s.syncTable("chatChannels", [row(A, "a"), row(B, "b")]);
    s.syncTable("chatChannels", [row(A, "a")], {
      transform: (_draft: any, table: Record<string, any>) => {
        const next = { ...table };
        delete next[B];
        return next;
      },
    });
    const after = useInboxStore.getState().chatChannels;
    expect(Object.keys(after)).toEqual([A]);
    expect(Object.isFrozen(after)).toBe(true);
    expect(() => structuredClone(after)).not.toThrow();
  });

  it("that copies the collection through the draft is refused at the commit", () => {
    const s = useInboxStore.getState();
    s.syncTable("chatChannels", [row(A, "a"), row(B, "b")]);
    const before = useInboxStore.getState().chatChannels;
    // A push that changes nothing leaves the draft's collection as base state,
    // so a spread of it copies a child draft per row.
    expect(() =>
      s.syncTable("chatChannels", [row(A, "a")], {
        transform: (draft: any) => {
          draft.chatChannels = Object.freeze({ ...draft.chatChannels });
        },
      }),
    ).toThrow(/committed a revoked draft at chatChannels\./);
    expect(useInboxStore.getState().chatChannels).toBe(before);
    expect(useInboxStore.getState().chatChannels[B].name).toBe("b");
  });
});

describe("reaction pages", () => {
  it("drop a stub that still holds a pending entry when its twin arrives", () => {
    const msg = serverId("msg1");
    const stub = chatReactionStubId(msg, "🎉");
    const twin = serverId("react1");
    useInboxStore.setState({
      chatReactions: { [stub]: { _id: stub, message_id: msg, user_id: ME, emoji: "🎉", channel_id: serverId("chan"), created_at: 1 } },
      pending: { [`chatReactions:${stub}`]: { type: "include", ts: 1 } },
    } as any);
    useInboxStore.getState().syncTable(
      "chatReactions",
      [{ _id: twin, message_id: msg, user_id: ME, emoji: "🎉", channel_id: serverId("chan"), created_at: 2 }],
      chatReactionSyncOpts([msg]),
    );
    const after = useInboxStore.getState();
    expect(Object.keys(after.chatReactions)).toEqual([twin]);
    expect(after.pending[`chatReactions:${stub}`]).toBeUndefined();
  });
});

describe("incomingLiftsExcludes from the registry", () => {
  it("brings a cleared call back when the server lists it again, beside readable rows", () => {
    const kept = serverId("callkept");
    const cleared = serverId("callgone");
    const call = (id: string, title: string) => ({ _id: id, title, started_at: 1 });
    const s = useInboxStore.getState();
    s.syncTable("callList", [call(kept, "kept")]);
    useInboxStore.setState({ pending: { [`callList:${cleared}`]: { type: "exclude", ts: 1 } } } as any);

    s.syncTable("callList", [call(kept, "kept"), call(cleared, "back")]);

    const after = useInboxStore.getState();
    expect(after.callList[cleared]?.title).toBe("back");
    expect(after.pending[`callList:${cleared}`]).toBeUndefined();
    expect(after.callList[kept]?.title).toBe("kept");
  });

  it("brings a left room's read row back with the room", () => {
    const read = serverId("readleft");
    const readRow = { _id: read, channel_id: A, team_id: "t1", user_id: ME, last_read_at: 5, notify_level: "mentions", updated_at: 5 };
    const s = useInboxStore.getState();
    s.syncTable("chatChannels", [row(A, "a")]);
    s.syncTable("chatReads", [readRow]);
    s.retireChatChannel(A);
    expect(useInboxStore.getState().pending[`chatReads:${read}`]?.type).toBe("exclude");

    s.syncTable("chatReads", [{ ...readRow, last_read_at: 9 }]);

    const after = useInboxStore.getState();
    expect(after.chatReads[read]?.last_read_at).toBe(9);
    expect(after.pending[`chatReads:${read}`]).toBeUndefined();
  });

  it("leaves a tombstone alone on a collection that has not opted in", () => {
    const s = useInboxStore.getState();
    useInboxStore.setState({ pending: { [`chatReactions:${A}`]: { type: "exclude", ts: 1 } } } as any);
    s.syncTable("chatReactions", [{ _id: A, message_id: B, user_id: ME, emoji: "x", channel_id: B, created_at: 1 }]);
    expect(useInboxStore.getState().chatReactions[A]).toBeUndefined();
    expect(useInboxStore.getState().pending[`chatReactions:${A}`]?.type).toBe("exclude");
  });
});
