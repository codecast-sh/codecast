// A Ship press on a session, wherever its button is (the header's panel, a run's card, a change's page, the phone): it
// names the change it is for (docs/architecture/changes.md CH10, rule 13), records the judged files its confirm listed
// as the person's approval, and asks the session to start the run. A press the server refuses sends nothing, and its
// words are held for the button to show. Pure of any UI: the phone's bundle reaches it.
import { useState } from "react";
import { runThroughMessage } from "../lib/line/flowMessages";
import type { JudgedFile } from "../lib/ship/judgedEdits";
import { useInboxStore } from "../store/inboxStore";
import { usePressApproval } from "./usePressApproval";

type ShipFlow = { slug: string; label: string; runs_as?: string };
/** Why a press was refused, and the change it named. */
export type ShipRefusal = { why: string; change: string | null };

/** How long a press waits to be recorded before the session is asked all the same: a slow line is no refusal. */
const RECORD_MS = 5_000;
const soon = <T,>(what: Promise<T>): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([what, new Promise<null>((done) => { timer = setTimeout(() => done(null), RECORD_MS); })]).finally(() => clearTimeout(timer));
};

/** `reviewing`: the confirm is open, which is when the judged files it approves are read. `forget` takes a refusal off the screen. `press` says whether the session was asked. */
export function useShipPress(conversationId: string, reviewing: boolean): { files: JudgedFile[] | null; refusal: ShipRefusal | null; forget: () => void; press: (flow: ShipFlow, change?: string | null) => Promise<boolean> } {
  const { files, record } = usePressApproval(conversationId, reviewing);
  const [refusal, setRefusal] = useState<ShipRefusal | null>(null);
  const press = async (flow: ShipFlow, change: string | null = null) => {
    setRefusal(null);
    const said = await soon(record(change ?? undefined));
    if (said?.refused) {
      setRefusal({ why: said.refused, change });
      return false;
    }
    useInboxStore.getState().sendMessage(conversationId, runThroughMessage(flow, change));
    return true;
  };
  return { files, refusal, forget: () => setRefusal(null), press };
}
