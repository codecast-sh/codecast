// The composer's Ship it switch and its send gate (lib/fireAndForget).
import { useCallback } from "react";
import { useInboxStore } from "../store/inboxStore";
import { startFireAndForgetFrom, type FireAndForgetImage } from "../lib/fireAndForget";

/** Whether the stub's Ship it switch is on. */
export function useFireAndForgetOn(stubId: string | null | undefined): boolean {
  return useInboxStore((s) => (stubId ? !!s.sessions[stubId]?._fireAndForget : false));
}

/** The composer's send gate while the switch is on: MessageInput hands over the text and pictures once it has
 *  emptied; the start runs in the background and the host closes or clears at once. */
export function useFireAndForgetSend(stubId: string | null | undefined) {
  return useCallback(async (text: string, images?: FireAndForgetImage[]) => {
    if (stubId) void startFireAndForgetFrom(stubId, text, images ?? []);
  }, [stubId]);
}
