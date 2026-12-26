// Two devices of one person (a laptop with a host and a follower window, a phone) over the sim backend, with the temporary-session
// controls mounted the way the app mounts them, for the tests that look at what every window shows once the presses have settled.
import { toast } from "sonner";
import { api, internal } from "@codecast/convex/convex/_generated/api";
import { inboxEpoch } from "@codecast/shared/contracts";
import { written } from "@codecast/shared/contracts/temporaryReview";
import { convexIdFor } from "@codecast/shared/contracts/__fixtures__/inboxProjectionGen";
import { genTeamWorld } from "@codecast/shared/contracts/__fixtures__/teamWorldGen";
import { makeSimBackend } from "@codecast/convex/convex/simBackend.testing";
import { useInboxStore } from "../../inboxStore";
import { applyCollectionFeed } from "../../../hooks/useSyncCollection";
import { settledDeleteNow } from "../../temporaryDelete";
import { putNewestPage, registerReviewWindow, startDeleteNow } from "../../temporaryReview";
import { isParkedDispatchError } from "../../mutativeMiddleware";
import { temporaryErrorText } from "../../../lib/temporaryErrors";
import { Net, type Delivery } from "./net";
import { advance, attachRealm, installRealm, now, stream } from "./realm";
import { SimDevice } from "./device";
import { windowOnline, type SimWindow } from "./window";

export { now, advance };
export function kit(seed: number, rows = 3) {
  installRealm(seed);
  const gen = genTeamWorld({ users: ["ada"], teams: [], rowsPerUser: rows, seed, epoch: inboxEpoch(now()) });
  const userId = gen.users[0]._id;
  const ID = convexIdFor("conversations:probe");
  const conv = { _id: ID, _creationTime: now() - 5e6, user_id: userId, agent_type: "claude_code", session_id: "probe-session", started_at: now() - 5e6, updated_at: now() - 60_000, message_count: 1, status: "active", is_private: true, team_visibility: "private", title: "Probe", workspace: `user:${userId}` };
  const per = gen.perUser.ada as any;
  per.conversations = [...(per.conversations ?? []), conv];
  const tables: Record<string, any[]> = { users: gen.users, teams: gen.teams, team_memberships: gen.team_memberships, ...per,
    messages: [{ _id: convexIdFor("messages:m0"), _creationTime: now() - 60_000, conversation_id: ID, role: "assistant", content: "hello", timestamp: now() - 60_000, message_uuid: "m0" }],
    pending_messages: [], inbox_hides: [], temporary_sessions: [], temporary_session_settings: [], deleted_sessions: [] };
  const windows = new Map<string, SimWindow>();
  let net!: Net;
  const events: Delivery[] = [];
  const backend = makeSimBackend({ tables, now, rngFor: (s) => stream(`call:${s}`), modules: { sessionDelete: () => import("@codecast/convex/convex/sessionDelete") }, mintId: (t, n) => convexIdFor(`${t}:${n}`),
    onSchedule: (job) => net.enqueue("sched", { due: job.due, label: job.name, producer: `sched ${job.name}`, run: () => backend.runScheduled(job) }) });
  const world: any = { backend, get net() { return net; }, windows, holdCatchUp: false };
  const told: Array<{ at: number; win: string; text: string }> = [];
  let current = "?";
  net = new Net({ rng: stream("net"), writes: backend.writes, now, advance, onOnline: (w: string) => windowOnline(world, w), onDeliver: (d: Delivery) => { events.push(d); current = d.channel; }, maxDeliveries: 200000, maxWrites: 200000 } as any);
  // What a BroadcastChannel brings another window comes before anything that crosses the network, as in a browser.
  { const step = net.step.bind(net); const near = (c: any) => /^(repl|bridge):/.test(c); (net as any).step = async (only?: any) => (await step((c) => near(c) && (!only || only(c)))) ?? (await step(only)); }
  attachRealm({ timers: net, serverCall: () => backend.activeCall() });
  (toast as any).error = (text: any) => { told.push({ at: now(), win: current, text: String(text) }); return 1; };
  const failNext = new Map<string, number>();
  const wire = async (w: SimWindow) => {
    const real = w.client.mutation;
    (w.client as any).mutation = (ref: any, args: any) => {
      const n = failNext.get(w.name) ?? 0;
      if (n > 0 && /Temporary/.test(String(args?.action))) { failNext.set(w.name, n - 1); return Promise.reject(new Error("network error: failed to fetch")); }
      return real(ref, args);
    };
    if (w.role === "host") {
      await w.run(() => { let sig: string | null = null; (w as any).mount("feed-temporarySessions", api.sessionDelete.listTemporary, () => ({}), (data: any) => {
        const s = JSON.stringify(data); if (s === sig) return; sig = s; // Convex pushes only a changed answer
        applyCollectionFeed("temporarySessions", data); }); });
    }
    let last = "";
    await w.run(() => (w as any).mount("wm", api.conversations.getTranscriptWatermark, () => ({ conversation_id: ID }), (d: any) => { const s = JSON.stringify(d); if (!d || s === last) return; last = s; useInboxStore.getState().syncRecord("conversations", ID, { ...d, _id: ID } as any); }));
    await w.tail(ID);
  };
  const row = () => backend.db._tables.temporary_sessions.find((r: any) => r.conversation_id === ID);
  const server = () => { const r = row(); if (!r) return "none"; return r.phase === "permanent" ? (r.permanent_reason === "kept" ? "kept" : "permanent") : r.phase; };
  const shown = (w: SimWindow) => { const r = (w.store.getState() as any).temporarySessions[ID]; return r?.phase ?? "none"; };
  const hidden = (w: SimWindow) => !!((w.store.getState() as any).sessions[ID]?.temporary_expired_at);
  const quiet = (p: Promise<any>, w: SimWindow) => p.catch((e: any) => { if (!isParkedDispatchError(e)) told.push({ at: now(), win: `press:${w.name}`, text: temporaryErrorText(e) }); });
  /** What the session's view registers while it is mounted (hooks/useNewestRows): the review's read, the rows on screen, and the way to
   *  put the newest page there. The read goes straight to the backend (a read that waited on the net would hold the window's turn open). */
  const showSession = (w: SimWindow) => registerReviewWindow(ID, {
    read: () => {
      const first = (useInboxStore.getState().messages[ID] ?? []).find((m) => !written(m));
      return backend.clientFor({ kind: "user", userId }).query(api.sessionDelete.readForPress, { conversation_id: ID, ...(first ? { from: { id: String(first._id), timestamp: first.timestamp } } : {}) } as any) as Promise<any>;
    },
    shown: () => (useInboxStore.getState().messages[ID] ?? []) as any[],
    put: (r, add) => putNewestPage(ID, r, add),
  });
  /** `del` is what the pill does: the review first, then the press that names its read. `reviews` counts the reads, `lines` the one
   *  short line each refused review told. */
  const reviews = { count: 0, lines: [] as string[] };
  const press = (w: SimWindow, what: "keep" | "mark" | "del", opts: { view?: boolean } = {}) => w.run(async () => {
    const st = useInboxStore.getState();
    if (what !== "del") { void quiet(what === "keep" ? st.keepTemporary(ID) : st.markTemporary(ID), w); return; }
    if (opts.view !== false) showSession(w);
    reviews.count++;
    const why = await startDeleteNow(ID);
    if (why) { reviews.lines.push(why); told.push({ at: now(), win: `press:${w.name}`, text: why }); return; }
    void quiet(settledDeleteNow(st, ID), w);
  });
  const say = (uuid: string, content = "new words") => backend.clientFor({ kind: "user", userId }).mutation(api.messages.addMessages, { conversation_id: ID, messages: [{ message_uuid: uuid, role: "assistant", content, timestamp: now() }] } as any);
  const sweep = () => backend.runInternal("sessionDelete:sweepTemporary", { phase: "active" });
  const makeIdle = () => { const r = row(); if (r) r.created_at = now() - 3 * 3600_000; const c = backend.db._tables.conversations.find((x: any) => x._id === ID); c.updated_at = now() - 3 * 3600_000; for (const m of backend.db._tables.messages) if (m.conversation_id === ID && m.timestamp > c.updated_at) m.timestamp = c.updated_at; };
  const device = (name: string) => new SimDevice(world, { userId }, name);
  const dirty = () => { for (const w of windows.values()) for (const c of (w as any).live.keys()) net.markDirty(c); };
  return { ID, userId, backend, get net() { return net; }, windows, told, events, failNext, wire, row, server, shown, hidden, press, reviews, say, sweep, makeIdle, device, dirty, world, internal };
}
export type Kit = ReturnType<typeof kit>;
