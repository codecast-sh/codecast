// The script largeCollectionLocks.test.ts runs in a process of its own, once
// per shape: `bun largeCollectionLocks.ts flat|large`. It drives the real store
// through liveElements, which "large" registers sharded before the store loads,
// and prints what each step left.
import "../../../test-helpers/preload";
import { forEachLock, isSharded, lockOf, rowOf } from "@platform/engine";
import { CLIENT_SYNC_REGISTRY, DISPATCH_TABLE_MAP } from "../../clientSyncRegistry";

const entry = (CLIENT_SYNC_REGISTRY as any).liveElements;
if (process.argv[2] === "large") entry.large = true;
// Acknowledgements reach a collection through its dispatch table; the live one
// sends its ops another way, so both shapes borrow one.
(DISPATCH_TABLE_MAP as any).liveElements = { table: "live_elements", kind: "collection" };

const { useInboxStore, syncLogScopeMetaKey } = await import("../../inboxStore");
const { liveRowId } = await import("../../liveArtifactsSlice");
const { applyUpdatesToStore } = await import("../../syncReplication");
const { HIDDEN_OVERRIDE_SETTLE_MS } = await import("../../inboxOverlays");

const KEY = "liveElements";
const DOC = "k17largeaaaaaaaaaaaaaaaaaaaaaaaa";
const SCOPE = "user:me";
const st = () => useInboxStore.getState() as any;
const idOf = (k: string) => liveRowId(DOC, "main", k);
const row = (k: string, fields: Record<string, any>) => ({ _id: idOf(k), doc_id: DOC, layer: "main", key: k, kind: "sticky", ...fields });
const push = (...rows: any[]) => st().syncTable(KEY, rows);
const edit = (k: string, set: Record<string, any>) => void st().applyLiveOps(DOC, "main", [{ k, set }]);
const read = (k: string) => rowOf(st()[KEY], idOf(k)) as any;
const lock = (k: string, field?: string) => lockOf(st(), KEY, idOf(k), field ? `${KEY}:${idOf(k)}:${field}` : `${KEY}:${idOf(k)}`) as any;
const locksOf = (k: string) => {
  const out: string[] = [];
  forEachLock(st(), KEY, (key) => { if (key.startsWith(`${KEY}:${idOf(k)}`)) out.push(key.slice(`${KEY}:${idOf(k)}`.length)); });
  return out;
};
const ack = (k: string, fields: Record<string, any>, position: number, lockIds?: string[]) =>
  st().stampSyncAck({ live_elements: { [idOf(k)]: fields } }, [{ scope_key: SCOPE, position }], Date.now() + 1, { local: true, lockIds });

st()._setDispatch(() => new Promise(() => {}), { owner: {} });
useInboxStore.setState({ syncMeta: {} } as any);
const result: Record<string, unknown> = {};

// Edit, acknowledged, the log arrives, then someone else's change.
push(row("a", { x: 1, y: 1 }));
edit("a", { x: 5 });
result.home = { sharded: isSharded(st()[KEY]), pending: Object.keys(st().pending).some((k) => k.startsWith(`${KEY}:`)) };
push(row("a", { x: 3, y: 1 }));
result.underLock = { x: read("a").x, y: read("a").y };
ack("a", { x: 5 }, 7, [lock("a", "x").lock]);
result.stamped = lock("a", "x").ack;
st().retireAckedPending(SCOPE, 7);
result.retired = { x: read("a").x, locks: locksOf("a") };
push(row("a", { x: 9, y: 1 }));
result.laterPush = read("a").x;

// The log passed the write before its ack came: the row the lock hid lands.
push(row("late", { x: 1 }));
edit("late", { x: 2 });
push(row("late", { x: 42 }));
useInboxStore.setState({ syncMeta: { [syncLogScopeMetaKey(SCOPE)]: { cursor: 50 } } } as any);
ack("late", { x: 2 }, 20, [lock("late", "x").lock]);
result.lateAck = { x: read("late").x, locks: locksOf("late") };

// An older send's ack beside a newer edit.
push(row("older", { x: 0 }));
edit("older", { x: 1 });
const first = lock("older", "x").lock;
edit("older", { x: 2 });
ack("older", { x: 1 }, 99, [first]);
result.olderAck = { x: read("older").x, held: !!lock("older", "x"), ack: lock("older", "x")?.ack ?? null };

// One record.
push(row("rec", { x: 1, y: 1 }));
edit("rec", { x: 5 });
st().syncRecord(KEY, idOf("rec"), row("rec", { x: 1, y: 3 }));
result.record = { x: read("rec").x, y: read("rec").y };

// The settle window.
push(row("old", { x: 1 }), row("fresh", { x: 1 }));
const realNow = Date.now;
Date.now = () => realNow() - HIDDEN_OVERRIDE_SETTLE_MS - 1000;
edit("old", { x: 2 });
Date.now = realNow;
edit("fresh", { x: 2 });
st().releaseSettledFieldLocks([idOf("old"), idOf("fresh")]);
result.settled = { old: !!lock("old", "x"), fresh: !!lock("fresh", "x") };

// What a lock saw.
const seenAfter = (k: string) => { push(row(k, { x: 1 })); edit(k, { x: 2 }); push(row(k, { x: 7 })); };
seenAfter("k1");
seenAfter("k2");
const before = !!lock("k1", "x").seen && !!lock("k2", "x").seen;
st().forgetLockSeen([`${KEY}:${idOf("k1")}:x`]);
st().forgetLockSeen([], [`${KEY}:${idOf("k2")}:`]);
result.forgot = { before, byKey: !!lock("k1", "x").seen, byRow: !!lock("k2", "x").seen };

// Prune, held out, lifted.
push(row("gone", { x: 1 }));
st().pruneFeedEntities(KEY, [idOf("gone")]);
const gone = read("gone") === undefined;
push(row("gone", { x: 8 }));
const heldOut = read("gone") === undefined;
st().clearFeedExcludes(KEY, [idOf("gone")]);
push(row("gone", { x: 8 }));
result.prune = { gone, heldOut, back: read("gone")?.x };

// A push that carries the row lifts its exclude, when the feed says so.
push(row("lift", { x: 1 }));
st().pruneFeedEntities(KEY, [idOf("lift")]);
st().syncTable(KEY, [row("lift", { x: 8 })], { incomingLiftsExcludes: true });
result.lifted = { x: read("lift")?.x, locks: locksOf("lift") };

// A change whose updated_at did not move, then the same push again.
push(row("stamp", { x: 1, updated_at: 100 }));
push(row("stamp", { x: 2, updated_at: 100 }));
const table = st()[KEY];
push(row("stamp", { x: 2, updated_at: 100 }));
result.sameStamp = { x: read("stamp").x, unchangedKeepsTable: st()[KEY] === table };

// A sibling window's delete, over a row made here and one that was not.
push(row("theirs", { x: 1 }));
void st().applyLiveOps(DOC, "main", [{ k: "made", put: { kind: "sticky", x: 1 } }]);
st()._applyReplicatedRemovals(KEY, [idOf("made"), idOf("theirs")]);
result.siblingDelete = { made: !!read("made"), other: !!read("theirs") };

// A sibling window's write, which echoes this window's own value.
push(row("sib", { x: 1, y: 1 }));
edit("sib", { x: 5 });
ack("sib", { x: 5 }, 99, [lock("sib", "x").lock]);
applyUpdatesToStore([{ key: KEY, upserts: [row("sib", { x: 5, y: 6 })] }] as any, { optimistic: true });
result.sibling = { x: read("sib").x, y: read("sib").y, ack: lock("sib", "x")?.ack ?? null };

console.log("RESULT " + JSON.stringify(result));
process.exit(0);
