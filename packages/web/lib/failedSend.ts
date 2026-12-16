// A `cast send` that failed (ct-112275): why it failed, in one line, and the
// person's way to put the same message into the target session. Shared by the
// web card (castBlocks CastSessionRefBlock) and the phone's (CastCommandBlock).
import { stripAnsiCodes } from "./ansi";
import { useEntityResolution } from "./entityDisplay";
import { useInboxStore } from "../store/inboxStore";
import { wakeCost } from "@codecast/convex/convex/wakeCost";

/**
 * The first line of a failed command's output that says something: ANSI
 * codes, tags and the harness's own "Exit code N" line are not the reason.
 */
export function sendFailureReason(output: string | undefined): string {
  const line = stripAnsiCodes(output ?? "")
    .replace(/<\/?[a-z_-]+>/gi, "")
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^exit code \d+$/i.test(l)) ?? "";
  return line.length > 140 ? `${line.slice(0, 139)}…` : line;
}

/**
 * Whether the send was held on purpose: the server refuses to wake a killed
 * session for another session's message ("Not sent. … was killed …") and the
 * CLI keeps the text. That hold is the system working, so it offers no Resend.
 */
export function sendWasHeld(output: string | undefined): boolean {
  return /^Not sent\./m.test(stripAnsiCodes(output ?? "").replace(/<\/?[a-z_-]+>/gi, "").replace(/^\s*(?:Error:\s*)?/gm, ""));
}

/**
 * What Resend puts into the target: the agent's message under a line naming
 * the session that wrote it, since it arrives through the person's composer
 * (where the server neutralizes any <session-message> frame of ours).
 */
export function resendBody(fromShortId: string | null, body: string): string {
  return fromShortId ? `Resending a message from ${fromShortId} that did not go through:\n\n${body}` : body;
}

/**
 * Resend a failed send's literal body to its target session through the
 * store's send path (it shows in the target at once), headed by the session
 * that wrote it. `send` is null unless the target resolves to a session the
 * viewer can reach that is not killed, and the send was not held on purpose:
 * a person's message restarts a stopped session, and that is never one bare
 * click (docs: UI conventions, consequential presses).
 *
 * Whether it was resent is one stamp in the person's synced client state,
 * keyed by the failed call's id: the card drawn beside the closed receipt,
 * the one inside it, a remount after scrolling, a reload and another device
 * all read the same fact, so no copy of the card offers a second send.
 */
export function useResendFailedSend({ callId, target, body, output, fromConversationId }: {
  callId: string; target: string; body: string; output: string; fromConversationId?: string;
}): { send: (() => void) | null; resent: boolean } {
  const { entity } = useEntityResolution(target, "session");
  const key = `resent_send_${callId}` as const;
  const resent = useInboxStore((s) => !!s.clientState?.dismissed?.[key]);
  // A session's short id is its id's first seven characters (conversations.ts).
  const fromShortId = fromConversationId ? fromConversationId.slice(0, 7) : null;
  const convId: string | undefined = entity?._id ? String(entity._id) : undefined;
  // `killed` reads no clock.
  const reachable = !!convId && !wakeCost(entity, 0).killed && !sendWasHeld(output);
  const send = reachable && body.trim() && !resent
    ? () => {
        const s = useInboxStore.getState();
        if (s.clientState?.dismissed?.[key]) return;
        s.updateClientDismissed(key, Date.now());
        const text = resendBody(fromShortId, body);
        const clientId = s.addOptimisticMessage(convId!, text);
        s.sendMessage(convId!, text, undefined, clientId);
      }
    : null;
  return { send, resent };
}
