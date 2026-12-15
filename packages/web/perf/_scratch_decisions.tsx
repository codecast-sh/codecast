// SCRATCH (not for commit): the decision document page (/decisions/sd-N) idle
// under server pushes. Mounts DecisionsPage with an id over a busy account
// (75 open team decisions, 2,000 sessions), plus the decision feeders the
// sync host mounts in DashboardLayout (useSyncCore's useSyncSessionDecisions,
// useSyncLineDecisionsEverywhere, useSyncOpenDecisionDetails). Every feed is
// answered; a run pushes one feed's answer again as fresh objects.
//
// Modes (DEC_MODE env or workload "decision:<mode>"):
//   load                 mount the page (hide/show)
//   same:<feed|all>      push the same answer, structuredCloned
//   unrelated:<feed|all> push with one undrawn decision's updated_at moved
//                         (listForTeam / listForUser / getWithDocMany carry it)
import type { Lent } from "./prioritiesHarness";
import type { Report } from "./harness";
import { server } from "./prioritiesHarness";
import { freezeCoarseClocks } from "./clocks";

type Bench = { run: () => Promise<Report>; reset: () => Promise<void> };

const TEAM = "team_dec";
const WS = `team:${TEAM}`;
const MATES = ["user_mate1", "user_mate2", "user_mate3"];
const N_DECISIONS = 75;
const OPEN = 10; // the decision whose page is open: sd-110
const UNRELATED = 50; // an undrawn decision that changes

const para = (i: number, n: number) => Array.from({ length: n }, (_, k) => `Paragraph ${k} of decision ${i}: the sync host re-applies the whole queue on every push, and the list re-sorts while nothing it shows has changed. We measured it on a busy account and the cost grows with the number of open decisions.`).join("\n\n");

export const FEEDS = {
  team: "decisionTeamList:listForTeam",
  user: "sessionDecisions:listForUser",
  lines: "sessionDecisions:listOpenForLines",
  doc: "sessionDecisions:getWithDoc",
  many: "sessionDecisions:getWithDocMany",
  thread: "decisionThread:thread",
  threads: "decisionThread:myThreads",
} as const;

export async function setupDecisions(mode: string, h: Lent): Promise<Bench> {
  const { w, act, useInboxStore, measure, settle, until, convId, ME } = h;
  freezeCoarseClocks(w);
  server.confirmAuth = true;
  h.skipShadowScan();
  const { DecisionsPage } = await import("../components/decisions/DecisionsPage");
  const { useSyncSessionDecisions, useSyncLineDecisionsEverywhere } = await import("../hooks/useSyncSessionDecisions");
  const { useSyncOpenDecisionDetails } = await import("../hooks/useSyncDecisionDetail");
  const realNow = Date.now();

  // The store: 2,000 sessions, the team, the viewer a member with the team active.
  const st = useInboxStore.getState() as any;
  st._setDispatch?.(async () => undefined);
  useInboxStore.setState({ sessions: {}, conversations: {}, pendingMessages: {}, drafts: {}, currentUser: { _id: ME, name: "Perf" }, clientStateInitialized: true } as any);
  useInboxStore.getState().syncTable("sessions", Object.values(h.sessionRows(2000)) as any);
  useInboxStore.getState().syncTable("teams" as any, [{ _id: TEAM, name: "Team D", icon: "rocket", color: "blue" }] as any);
  try {
    useInboxStore.getState().syncTable("teamMembers" as any, [ME, ...MATES].map((u, i) => ({ _id: `tm_${i}`, user_id: u, team_id: TEAM, name: u === ME ? "Perf" : `Mate ${i}`, role: i === 0 ? "admin" : "member" })) as any);
  } catch (e) { console.warn("teamMembers seed", e); }
  useInboxStore.getState().updateClientUI({ active_team_id: TEAM } as any);

  // 75 open decisions in the team workspace. Half are in the viewer's queue.
  const decisions = Array.from({ length: N_DECISIONS }, (_, i) => {
    const conv = convId(i * 3);
    const asker = i % 4 === 0 ? MATES[i % 3] : ME;
    const asked = i % 2 === 0 ? [ME] : [MATES[i % 3]];
    return {
      _id: `jd7${String(i).padStart(29, "0")}`, _creationTime: realNow - i * 3_600_000, short_id: `sd-${100 + i}`,
      conversation_id: conv, session_id: `s-${i * 3}`, user_id: asker,
      question: `Decision ${i}: when a card is declined at checkout, do we retry it or ask the person for another card, for the ${i}th flow?`,
      context_md: para(i, 12),
      options: [
        { label: "Retry once, then ask", description: "Retries the charge after an hour; most declines clear. ".repeat(4), cost: "small", risk: "low" },
        { label: "Ask for another card", description: "Emails the person straight away with a link. ".repeat(4) },
        { label: "Do nothing", description: "The order stays pending until the person notices. ".repeat(3) },
      ],
      blocking: i % 3 === 0, default_option: i % 3 === 0 ? undefined : 0, impact: 1 + (i % 5), impact_reason: "Checkout revenue waits on it.",
      status: "pending", kind: "single", category: i % 2 ? "product" : "review", doc_id: `kd7${String(i).padStart(29, "0")}`, report_slug: `rep${i}`,
      asked_user_ids: asked, hops: [], holder_key: `user:${asked[0]}`, scope_keys: [`project:/src/p${i % 40}`],
      created_at: realNow - i * 3_600_000, asked_message_count: 120, updated_at: realNow - i * 1_800_000,
      session_title: `Session ${i * 3}`, project_path: `/src/p${(i * 3) % 40}`,
      // decisionRowsForViewer's fields
      passed_to: null, in_queue: i % 2 === 0, snoozed_until: null, parked_on: null, park_note: null, problem_severity: null,
    };
  });
  const teamAnswer = (ds: any[]) => ds.map((d) => ({ ...d, team_workspace: WS }));
  const userAnswer = (ds: any[]) => ds.filter((d) => d.in_queue);
  const detailOf = (d: any) => ({
    decision: d,
    doc: { _id: d.doc_id, title: `Report for ${d.short_id}`, content: `# ${d.question}\n\n${para(Number(d.short_id.slice(3)), 20)}`, updated_at: d.updated_at },
    task: null, stack: null, ladder: [],
    asked_users: d.asked_user_ids.map((u: string) => ({ _id: u, name: u === ME ? "Perf" : "Mate" })),
    holder_role: null, grant_offer: null, grant: null, superseded: null,
  });
  const open = decisions[OPEN];
  const comments = Array.from({ length: 5 }, (_, k) => ({
    _id: `rc7${String(k).padStart(29, "0")}`, decision_id: open._id, content: `Comment ${k}: I think we should retry once. `.repeat(3), client_id: `c-${k}`,
    created_at: realNow - (5 - k) * 600_000, author_kind: k % 2 ? "agent" : "user", ...(k % 2 ? {} : { author_user_id: MATES[0] }), author_name: k % 2 ? "Agent" : "Mate 0",
  }));
  const readOf = (d: any, k: number) => ({ _id: `decision:d:${d._id}`, kind: "decision", root_key: `d:${d._id}`, team_id: TEAM, decision_id: d._id, title: d.question, last_activity_at: realNow - k * 60_000, last_read_at: realNow - k * 60_000, updated_at: realNow - k * 60_000, unread: 0 });
  const threadAnswer = () => ({
    _id: open._id, decision_short_id: open.short_id,
    owner: { conversation_id: open.conversation_id, short_id: "jx7abcd", name: "Session 30", via: "asker" },
    comments,
    read: readOf(open, OPEN),
  });
  const myThreadsAnswer = () => decisions.slice(0, 20).map((d, k) => readOf(d, k));

  const answersFor = (ds: any[]): Record<string, unknown> => ({
    [FEEDS.team]: teamAnswer(ds),
    [FEEDS.user]: userAnswer(ds),
    [FEEDS.lines]: [],
    [FEEDS.doc]: detailOf(ds[OPEN]),
    [FEEDS.many]: ds.filter((d) => d.status === "pending").map(detailOf),
    [FEEDS.thread]: threadAnswer(),
    [FEEDS.threads]: myThreadsAnswer(),
  });
  for (const [k, v] of Object.entries(answersFor(decisions))) server.answers.set(k, v);
  const pushAnswer = (name: string, value: unknown) => {
    server.answers.set(name, value);
    for (const l of server.listeners.get(name) ?? []) l();
  };

  function HostDecisionFeeders() {
    useSyncSessionDecisions();
    useSyncLineDecisionsEverywhere();
    useSyncOpenDecisionDetails();
    return null;
  }

  const host = h.mount();
  const drawn = () => !!host.querySelector(".decision-question") && host.textContent!.includes(open.question);
  const show = async () => {
    await h.render(<><HostDecisionFeeders /><DecisionsPage id={open.short_id} /></>);
    await until(drawn, "the decision to draw");
    await settle();
  };
  const hide = async () => { await h.clear(); await settle(); };
  await show();
  if (process.env.DEC_DEBUG) {
    const s = useInboxStore.getState() as any;
    console.log("sessionDecisions", Object.keys(s.sessionDecisions).length, "decisionDetails", Object.keys(s.decisionDetails).length, "comments", Object.keys(s.decisionComments).length, "listeners", [...server.listeners].map(([k, v]) => `${k}:${v.size}`).join(" "));
    console.log("list rows drawn", host.querySelectorAll("[data-decision-row], [data-decision-id]").length, "dom nodes", host.querySelectorAll("*").length);
  }

  const [kind, which = "all"] = mode.split(":");
  if (kind === "load") {
    await hide();
    return { run: () => measure(show), reset: hide };
  }
  let n = 0;
  // A session the page does not draw: a heartbeat (last_heartbeat only), or a turn ending (working -> idle, a status
  // change sessionStructuralSig carries), as the sessions feed's delta lands it.
  if (kind === "session-beat" || kind === "session-status") {
    const id = convId(1001);
    return {
      run: () => measure(async () => {
        n++;
        const row = useInboxStore.getState().sessions[id] as any;
        const patch = kind === "session-beat" ? { last_heartbeat: realNow + n * 1000 } : (n % 2 ? { status: "active", is_idle: false, agent_status: "working", updated_at: realNow + n * 1000 } : { status: "completed", is_idle: true, agent_status: "idle", updated_at: realNow + n * 1000 });
        await act(async () => { useInboxStore.getState().syncTable("sessions", [structuredClone({ ...row, ...patch })] as any, { isDelta: true } as any); });
        await settle();
      }),
      reset: () => settle(),
    };
  }
  const names = which === "all" ? Object.values(FEEDS) : [FEEDS[which as keyof typeof FEEDS]];
  if (!names[0]) throw new Error(`no feed ${which}`);
  return {
    run: () => measure(async () => {
      n++;
      let ds = decisions;
      if (kind === "unrelated") ds = decisions.map((d, i) => (i === UNRELATED ? { ...d, updated_at: realNow + n * 1000 } : d));
      else if (kind !== "same") throw new Error(`no mode ${kind}`);
      const answers = answersFor(ds);
      // Each feed's answer decoded afresh, as a websocket push is; one act, as one transition.
      await act(async () => { for (const name of names) pushAnswer(name, structuredClone(answers[name])); });
      await settle();
    }),
    reset: () => settle(),
  };
}
