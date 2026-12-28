// What the session overview shows while no overview is written: what people
// asked, from the messages the window already holds. Requests only. What came
// of them is the written overview's to say.
import { parseDecisionAnswer } from "@codecast/shared/contracts/decisionAnswers";
import { buildNavigatorRows, mergeNavigatorSources, stripInvisible } from "./messageNavigator";
import { clipAsk, type NarrativeStep } from "./overviewView";

type Cached = Parameters<typeof mergeNavigatorSources>[0];
type Loaded = Parameters<typeof mergeNavigatorSources>[1];

/** One thing someone asked. `name`: the sender a relayed message carries. */
export type FirstLookAsk = { id: string; at: number; text: string; asked: NarrativeStep["asked"]; name?: string };
/** The first request and the latest ones, oldest first, and how many lie between them. */
export type FirstLook = { asks: FirstLookAsk[]; between: number };

const LATEST = 3;

export function firstLook(cached: Cached, loaded: Loaded, launched: boolean): FirstLook {
  // A tap on a card answers a request someone else made.
  const written = mergeNavigatorSources(cached, loaded).filter((m) => { const a = parseDecisionAnswer(m.content); return !a || !!a.detail; });
  const rows = buildNavigatorRows(written).filter((r) => r.kind === "user" && stripInvisible(r.display).trim());
  const kept = rows.length <= LATEST + 1 ? rows : [rows[0], ...rows.slice(-LATEST)];
  return {
    between: rows.length - kept.length,
    asks: kept.map((r, i) => ({
      id: r._id,
      at: r.timestamp,
      text: clipAsk(r.display),
      // A program wrote the brief that opened a session it started.
      asked: { message_id: r._id, at: r.timestamp, from: launched && i === 0 && !r.fromUserId ? "session" : "person", ...(r.fromUserId ? { by: r.fromUserId } : {}) },
      ...(r.wireFrom && !r.fromUserId ? { name: r.wireFrom } : {}),
    })),
  };
}

/** Which user rows a loaded transcript holds, remembered per list, so a streaming reply neither recounts nor re-renders. */
const sigs = new WeakMap<object, string>();
export function userRowsSig(messages: ReadonlyArray<{ _id: string; role: string; tool_results?: unknown[] | null }> | undefined): string {
  if (!messages) return "";
  let sig = sigs.get(messages);
  if (sig === undefined) {
    let count = 0, first = "", last = "";
    for (const m of messages) if (m.role === "user" && !m.tool_results?.length) { count++; first ||= m._id; last = m._id; }
    sigs.set(messages, (sig = count ? `${count}:${first}:${last}` : ""));
  }
  return sig;
}
