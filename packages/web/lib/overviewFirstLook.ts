// What the session overview shows while no overview is written: what people
// asked, from the messages the window already holds. Requests only. What came
// of them is the written overview's to say.
import { parseDecisionAnswer } from "@codecast/shared/contracts/decisionAnswers";
import { buildNavigatorRows, mergeNavigatorSources, stripInvisible } from "./messageNavigator";
import type { NarrativeStep } from "./overviewView";

type Cached = Parameters<typeof mergeNavigatorSources>[0];
type Loaded = Parameters<typeof mergeNavigatorSources>[1];

/** One thing someone asked. `name`: the sender a relayed message carries. `clipped`: the window holds only its opening. */
export type FirstLookAsk = { id: string; at: number; text: string; asked: NarrativeStep["asked"]; name?: string; clipped?: boolean };

/** Everything people asked, oldest first. */
export function firstLook(cached: Cached, loaded: Loaded, launched: boolean): FirstLookAsk[] {
  // An answer to a card is that card's business, as in newAsksSince.
  const written = mergeNavigatorSources(cached, loaded).filter((m) => !parseDecisionAnswer(m.content));
  // A line codecast delivered for a program reads as typed words; only its mark tells.
  const programs = new Set([...(cached ?? []), ...(loaded ?? [])].filter((m) => (m as { queued?: string }).queued === "program").map((m) => m._id));
  const rows = buildNavigatorRows(written).filter((r) => r.kind === "user" && !programs.has(r._id) && stripInvisible(r.display).trim());
  return rows.map((r, i) => ({
    id: r._id,
    at: r.timestamp,
    text: r.display.trim(),
    // The cache keeps a request's opening (NAV_ROW_SNIPPET_CHARS); one the window holds in full came through whole.
    ...(r.clipped && !loaded?.some((m) => m._id === r._id) ? { clipped: true } : {}),
    // A program wrote the brief that opened a session it started.
    asked: { message_id: r._id, at: r.timestamp, from: launched && i === 0 && !r.fromUserId ? "session" as const : "person" as const, ...(r.fromUserId ? { by: r.fromUserId } : {}) },
    ...(r.wireFrom && !r.fromUserId ? { name: r.wireFrom } : {}),
  }));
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
