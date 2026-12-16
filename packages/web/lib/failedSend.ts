// A `cast send` that failed (ct-112275): why it failed, in one line, and the
// person's way to put the same message into the target session. Shared by the
// web card (castBlocks CastSessionRefBlock) and the phone's (CastCommandBlock).
import { stripAnsiCodes } from "./ansi";
import { useEntityResolution } from "./entityDisplay";
import { useInboxStore } from "../store/inboxStore";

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
 * Resend a failed send's literal body to its target session, as a message
 * from the person, through the store's send path (it shows in the target at
 * once). `send` is null until the target resolves to a session the viewer can
 * reach, so the button never offers what cannot go out.
 *
 * Whether it was resent is one stamp in the person's synced client state,
 * keyed by the failed call's id: the card drawn beside the closed receipt,
 * the one inside it, a remount after scrolling, a reload and another device
 * all read the same fact, so no copy of the card offers a second send.
 */
export function useResendFailedSend(callId: string, target: string, body: string): { send: (() => void) | null; resent: boolean } {
  const { entity } = useEntityResolution(target, "session");
  const key = `resent_send_${callId}` as const;
  const resent = useInboxStore((s) => !!s.clientState?.dismissed?.[key]);
  const convId: string | undefined = entity?._id ? String(entity._id) : undefined;
  const send = convId && body.trim() && !resent
    ? () => {
        const s = useInboxStore.getState();
        if (s.clientState?.dismissed?.[key]) return;
        s.updateClientDismissed(key, Date.now());
        const clientId = s.addOptimisticMessage(convId, body);
        s.sendMessage(convId, body, undefined, clientId);
      }
    : null;
  return { send, resent };
}
