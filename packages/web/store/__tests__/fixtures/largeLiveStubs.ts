// The script largeLiveStubs.test.ts runs in a process of its own, once per
// shape and path: `bun largeLiveStubs.ts flat|large drop|reload`. "large"
// registers liveElements sharded before the store loads. It prints what a
// placeholder doc left behind.
import "../../../test-helpers/preload";
import { emptySharded, isSharded, rowIds, rowOf } from "@platform/engine";
import { CLIENT_SYNC_REGISTRY } from "../../clientSyncRegistry";

const [shape, path] = process.argv.slice(2);
if (shape === "large") (CLIENT_SYNC_REGISTRY as any).liveElements.large = true;

const { useInboxStore } = await import("../../inboxStore");
const { liveRowId } = await import("../../liveArtifactsSlice");
const { flushSyncPublishes } = await import("../../syncTransaction");

const DOC = "k17realaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER = "k17otheraaaaaaaaaaaaaaaaaaaaaaaa";
const STUB = "docstub-largetest1";
const NEAR = "docstub-largetest12"; // the same prefix, another placeholder
const st = () => useInboxStore.getState() as any;
const idOf = (doc: string, key: string, layer: any = "main") => liveRowId(doc, layer, key);
const row = (doc: string, key: string, x: number, layer = "main") => ({ _id: idOf(doc, key, layer), doc_id: doc, layer, key, kind: "sticky", x, rev: 1 });
const rowsOf = (doc: string) => rowIds(st().liveElements).filter((id) => id.startsWith(`${doc}|`)).sort();

const sent: any[][] = [];
st()._setDispatch(async (action: string, args: any[]) => {
  if (action === "applyLiveOps") sent.push([args[0], args[1], [...args[2]].sort((a: any, b: any) => a.k.localeCompare(b.k))]);
  return { rev: 1, keys: [] };
}, { owner: {} });

// Enough rows to spread over many shards, with a comment among them.
const placeholder = [...Array.from({ length: 40 }, (_, i) => row(STUB, `el_${String(i).padStart(2, "0")}`, i)), row(STUB, "note", 1, "comments")];
const others = [row(NEAR, "el_00", 1), row(OTHER, "el_00", 2), row(OTHER, "el_01", 3)];
const result: Record<string, unknown> = {};

if (path === "drop") {
  st().syncTable("liveElements", [...placeholder, ...others]);
  st().syncTable("docs", [{ _id: STUB, title: "Untitled board", client_key: STUB }, { _id: OTHER, title: "Other" }]);
  const kept = rowOf(st().liveElements, idOf(OTHER, "el_00"));
  result.before = rowsOf(STUB).length;
  st().liveDropStub(STUB);
  result.after = rowsOf(STUB).length;
  result.near = rowsOf(NEAR).length;
  result.other = rowsOf(OTHER).length;
  result.keptIdentity = rowOf(st().liveElements, idOf(OTHER, "el_00")) === kept;
  result.docs = [!!st().docs[STUB], !!st().docs[OTHER]];
} else {
  // A reload: the watcher starts on an empty store, other state changes first,
  // the cached elements load, then the docs row the server made arrives.
  const { watchStubDocs } = await import("../../../components/live/liveStubDocs");
  const { whenLiveSent } = await import("../../../components/live/useLiveArtifact");
  // The watcher runs only in a page. Given one now, the store above it still booted as a script's.
  (globalThis as any).window = { location: { pathname: "/", search: "" } };
  watchStubDocs();
  // While no artifact is cached, an unrelated store change reads nothing of the collection.
  let reads = 0;
  const count = <T,>(v: T): T => { reads++; return v; };
  const empty = new Proxy(shape === "large" ? emptySharded() : {}, {
    get: (t, k) => count(Reflect.get(t, k)),
    ownKeys: (t) => count(Reflect.ownKeys(t)),
  });
  useInboxStore.setState({ liveElements: empty } as any);
  reads = 0;
  for (let i = 0; i < 20; i++) useInboxStore.setState({ syncMeta: { [`n${i}`]: {} } } as any);
  result.idleReads = reads;
  useInboxStore.setState({ liveElements: Object.fromEntries([...placeholder, ...others].map((r) => [r._id, r])) } as any);
  result.waiting = { stub: rowsOf(STUB).length, real: rowsOf(DOC).length, sent: sent.length };
  st().syncTable("docs", [{ _id: DOC, title: "Untitled board", doc_type: "board", client_key: STUB }]);
  flushSyncPublishes();
  // The comments go out after the board's answer: one send at a time per doc.
  await whenLiveSent(DOC, 5000);
  result.stub = rowsOf(STUB).length;
  result.near = rowsOf(NEAR).length;
  result.real = rowsOf(DOC).length;
  result.value = (rowOf(st().liveElements, idOf(DOC, "el_07")) as any)?.x;
  result.sent = sent.map(([doc, layer, ops]) => [doc, layer, ops.length]);
}
result.sharded = isSharded(st().liveElements);

console.log("RESULT " + JSON.stringify(result));
process.exit(0);
