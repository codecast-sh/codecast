// Fire and forget (docs/architecture/fire-and-forget.md): the start the
// composer's Ship it makes: the composer's own create (convex dispatch
// createSession) with the flag and the request as its first turn.
import { toast } from "sonner";
import { createOptionsFromStub, useInboxStore } from "../store/inboxStore";
import { awaitUpload } from "./pendingUploads";

export type FireAndForgetImage = { storageId?: string; previewUrl: string; mime: string; uploading: boolean };

const gist = (text: string) => {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
};

/** Start the stub's request fire and forget, as a fresh session with every pick the stub's pickers hold
 *  (createOptionsFromStub): the same create the composer's send makes, plus the flag and the first turn. The stub
 *  itself stays as it is, like a send to a role. A refused start reopens a composer on the same words. */
export async function startFireAndForgetFrom(stubId: string, text: string, images: FireAndForgetImage[] = []): Promise<void> {
  const store = useInboxStore.getState();
  const row = store.sessions[stubId] as Record<string, any> | undefined;
  const reopen = () => useInboxStore.getState().openCompose(text, { projectPath: row?.project_path || undefined, gitRoot: row?.git_root || undefined, agentType: row?.agent_type, ...(row?.target_device_id ? { deviceId: row.target_device_id } : {}) });
  try {
    const ids = (await Promise.all(images.map((img) => img.storageId ?? awaitUpload(img.previewUrl)))).filter((x): x is string => !!x);
    const opts = createOptionsFromStub(store, stubId, { firstMessage: { content: text, clientId: "" } });
    const conversationId = await store.createSession({
      ...opts,
      session_id: freshSessionId(),
      fire_and_forget: true,
      first_message: text,
      ...(ids.length ? { first_message_images: ids } : {}),
    });
    // A new project it started is its own; the blank left behind starts none.
    if (opts.new_project) useInboxStore.getState().setSessionNewProject(stubId, false);
    toast.success(`Shipping: ${gist(text) || "your change"}`, {
      description: "It comes back only if it needs you.",
      action: conversationId ? { label: "Watch", onClick: () => useInboxStore.getState().navigateToSession(String(conversationId)) } : undefined,
    });
  } catch (err) {
    toast.error(`Could not start it: ${err instanceof Error ? err.message : String(err)}`);
    reopen();
  }
}

const freshSessionId = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
