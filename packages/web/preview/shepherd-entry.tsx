// Preview entry: the real Shepherd line of a task over made-up rows, one per state, for eyeballing and screenshotting
// without a backend (vite.preview-shepherd.config.ts). `?theme=light` flips the theme (default dark).
import "../app/globals.css";
import React from "react";
import { createRoot } from "react-dom/client";
import { TaskShepherdLine } from "../components/tasks/TaskShepherdLine";
import { useInboxStore } from "../store/inboxStore";

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.add(params.get("theme") === "light" ? "light" : "dark", "modern-style");

const session = { id: "c1", short_id: "jx7k2m", title: "Queue work" };
const base = { enabled: true, mine: true, per_hour: 6, session };
const now = Date.now();
const cases: Array<{ label: string; id: string; line?: Record<string, unknown>; status?: string }> = [
  { label: "Not shepherded: pick a session", id: "t0" },
  { label: "Idle", id: "t1", line: { ...base, state: "idle", waiting: 0 } },
  { label: "Something waits", id: "t2", line: { ...base, state: "waiting", waiting: 2 } },
  { label: "Message sent, not read", id: "t3", line: { ...base, state: "sent", waiting: 1 } },
  { label: "Last message read", id: "t4", line: { ...base, state: "told", waiting: 0, wake_count: 3 } },
  { label: "The hour's limit spent", id: "t5", line: { ...base, state: "limited", waiting: 3, limited_until: now + 22 * 60_000 } },
  { label: "Paused: Resume", id: "t6", line: { ...base, state: "paused", waiting: 2, trigger_id: "trig1" } },
  { label: "One comment kept: Tell the session", id: "t7", line: { ...base, state: "idle", waiting: 0, kept: [{ who: "mia", where: "linear", what: "comment" }] } },
  { label: "Several kept, and something waits", id: "t8", line: { ...base, state: "waiting", waiting: 1, kept: [{ who: "mia", where: "linear", what: "comment" }, { who: "noor", where: "github", what: "edited" }, { where: "kaneo", what: "edited" }] } },
  { label: "Off by itself: its session was killed", id: "t9", line: { _id: "t9", task_id: "t9", enabled: false, mine: false, state: "off", off_reason: "killed" } },
  { label: "Off by itself: access lost", id: "t10", line: { _id: "t10", task_id: "t10", enabled: false, mine: false, state: "off", off_reason: "access" } },
  { label: "A teammate's session (seen by someone who cannot open it)", id: "t11", line: { _id: "t11", task_id: "t11", enabled: true, mine: false } },
];

useInboxStore.setState({
  currentUser: { _id: "me" },
  conversations: { c1: { _id: "c1", is_own: true, title: "Queue work", session_id: "s1" } },
  sessions: { c1: { _id: "c1", title: "Queue work", session_id: "s1", updated_at: now } },
  taskShepherds: Object.fromEntries(cases.filter((c) => c.line).map((c) => [c.id, { _id: c.id, task_id: c.id, ...c.line }])),
} as any);

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <div className="min-h-screen bg-sol-bg text-sol-text" style={{ padding: "28px 36px 60px" }}>
      <div style={{ maxWidth: 760 }}>
        {cases.map((c) => (
          <section key={c.id} className="mb-5" data-case={c.id}>
            <div className="mb-1 text-meta text-sol-text-dim">{c.label}</div>
            <TaskShepherdLine task={{ _id: c.id, short_id: `ct-${c.id.slice(1)}`, status: c.status ?? "open", conversation_ids: ["c1"] }} />
          </section>
        ))}
      </div>
    </div>
  </React.StrictMode>,
);
