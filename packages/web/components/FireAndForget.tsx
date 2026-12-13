"use client";
// Fire and forget (docs/architecture/fire-and-forget.md): the new-session
// composer's Ship it switch. On, the send starts a session that makes the
// change, ships it through the project's default flow to production and stays
// out of every list; it comes back only when it needs the person. The blank
// stub is never created: the start goes to the server whole (convex spawn.ts
// startFireAndForget), and the composer closes or clears like a send to a role.
import { useCallback } from "react";
import { toast } from "sonner";
import { modelOptionKey } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { awaitUpload } from "../lib/pendingUploads";
import { isConvexId } from "../lib/entityLinks";
import { ModeSwitch } from "./SessionModeToggles";
import type { ConversationData } from "./conversation/types";

type GateImage = { storageId?: string; previewUrl: string; mime: string; uploading: boolean };

/** Whether the stub's Ship it switch is on. */
export function useFireAndForgetOn(stubId: string | null | undefined): boolean {
  return useInboxStore((s) => (stubId ? !!s.sessions[stubId]?._fireAndForget : false));
}

/** The switch, beside the composer's other launch switches. Shown only before the session exists. */
export function NewSessionShipSwitch({ conversation }: { conversation: ConversationData }) {
  const id = conversation._id;
  const on = useFireAndForgetOn(id);
  if (isConvexId(id)) return null;
  return (
    <ModeSwitch
      on={on}
      accent="violet"
      label="ship it"
      title="Fire and forget: the session makes the change, ships it to production and stays out of your inbox unless it needs you"
      onClick={() => useInboxStore.getState().setStubFireAndForget(id, !on)}
    />
  );
}

const gist = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
};

/** Start the stub's request fire and forget, with the launch its pickers show. A refused start reopens a composer on
 *  the same words, so nothing typed is lost. */
export async function startFireAndForgetFrom(stubId: string, text: string, images: GateImage[] = []): Promise<void> {
  const store = useInboxStore.getState();
  const row = store.sessions[stubId] as Record<string, any> | undefined;
  const agentType: string = row?.agent_type || "claude_code";
  const projectPath: string | undefined = row?.project_path || undefined;
  const targetDeviceId: string | null = row?.target_device_id ?? null;
  const model = modelOptionKey(row?.model, agentType);
  try {
    const ids = (await Promise.all(images.map((img) => img.storageId ?? awaitUpload(img.previewUrl)))).filter((x): x is string => !!x);
    const started = (await store.fireAndForget({
      prompt: text,
      agentType,
      projectPath,
      gitRoot: row?.git_root || projectPath,
      ...(model !== "default" ? { model } : {}),
      ...(row?.effort ? { effort: row.effort } : {}),
      targetDeviceId,
      targetPicked: !!targetDeviceId && row?.picked_device_id === targetDeviceId,
      ...(ids.length ? { imageStorageIds: ids } : {}),
    })) as { conversation_id?: string } | null | undefined;
    toast.success(`Shipping: ${gist(text) || "your change"}`, {
      description: "It comes back only if it needs you.",
      action: started?.conversation_id
        ? { label: "Watch", onClick: () => useInboxStore.getState().navigateToSession(String(started.conversation_id)) }
        : undefined,
    });
  } catch (err) {
    toast.error(`Could not start it: ${err instanceof Error ? err.message : String(err)}`);
    useInboxStore.getState().openCompose(text, { projectPath, gitRoot: row?.git_root, agentType, ...(targetDeviceId ? { deviceId: targetDeviceId } : {}) });
  }
}

/** The composer's send gate while the switch is on: MessageInput hands over the text and pictures once it has
 *  emptied; the start runs in the background and the host closes or clears at once. */
export function useFireAndForgetSend(stubId: string | null | undefined) {
  return useCallback(async (text: string, images?: GateImage[]) => {
    if (stubId) void startFireAndForgetFrom(stubId, text, images ?? []);
  }, [stubId]);
}
