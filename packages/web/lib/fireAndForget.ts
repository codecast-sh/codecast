// Fire and forget (docs/architecture/fire-and-forget.md): the start the
// composer's Ship it makes. The blank stub is never created: the request goes to
// the server whole (convex spawn.ts startFireAndForget) with the launch the
// stub's pickers show, and a refused start reopens a composer on the same words.
import { toast } from "sonner";
import { modelOptionKey } from "@codecast/shared/contracts";
import { useInboxStore } from "../store/inboxStore";
import { awaitUpload } from "./pendingUploads";

export type FireAndForgetImage = { storageId?: string; previewUrl: string; mime: string; uploading: boolean };

const gist = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
};

/** Start the stub's request fire and forget, with the launch its pickers show. A refused start reopens a composer on
 *  the same words, so nothing typed is lost. */
export async function startFireAndForgetFrom(stubId: string, text: string, images: FireAndForgetImage[] = []): Promise<void> {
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
