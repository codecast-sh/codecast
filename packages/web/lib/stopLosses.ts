// What stopping these sessions would lose, asked of the server for the ones
// whose rows here cannot say: a session outside the inbox window has a thin row
// (sessionRowFromSummary defaults it to idle with nothing queued), and none of
// its workers. Both apps call it, so it imports by relative path only.
import { api } from "@codecast/convex/convex/_generated/api";
import type { StopLossesById } from "../components/consequential/killReview";
import type { QueryClient } from "./holdSessions";

/** Past this the answer is "could not say" (a query on a dead socket never settles). */
const ASK_MS = 6_000;
const AT_ONCE = 8;

export async function readStopLosses(convex: QueryClient, ids: readonly string[], askMs = ASK_MS): Promise<StopLossesById> {
  const out: StopLossesById = {};
  const left = [...new Set(ids)];
  const ask = async (id: string) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), askMs); });
    try {
      out[id] = (await Promise.race([convex.query(api.closeAdvice.stopLosses, { conversation_id: id }), late])) ?? null;
    } catch (err) {
      console.warn("[stopLosses] not read", { id, err });
      out[id] = null;
    } finally { clearTimeout(timer); }
  };
  const next = async (): Promise<void> => { for (let id = left.shift(); id; id = left.shift()) await ask(id); };
  await Promise.all(Array.from({ length: Math.min(AT_ONCE, left.length) }, next));
  return out;
}
