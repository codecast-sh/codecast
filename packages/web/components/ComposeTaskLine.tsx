"use client";
// The task a new-session composer is bound to (lib/taskCompose, a compose
// link): named over the composer's question, as a live pill that opens it, so
// the person sees what the session they are about to start will work on.
import { RevealHostCtx } from "../lib/revealHost";
import { EntityIdPill } from "./EntityIdPill";

/** `sig`: the stub's bound task as lib/taskCompose useComposeTaskSig gives it ("" draws nothing). */
export function ComposeTaskLine({ sig }: { sig: string }) {
  if (!sig) return null;
  const [shortId, title] = sig.split("\u0001");
  return (
    <div data-compose-task={shortId} className="flex w-full max-w-2xl min-w-0 justify-center px-4 text-sm">
      {/* A plain pill: no band to open into inside the composer. */}
      <RevealHostCtx.Provider value={null}>
        <EntityIdPill type="task" shortId={shortId} label={title || undefined} wide />
      </RevealHostCtx.Provider>
    </div>
  );
}
