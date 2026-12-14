// Fire and forget (docs/architecture/fire-and-forget.md): the start the
// composer's Ship it makes: the composer's own create (convex dispatch
// createSession) with the flag and the request as its first turn.
import { toast } from "sonner";
import { humanizeConvexError } from "@codecast/shared/contracts";
import { createOptionsFromStub, useInboxStore } from "../store/inboxStore";
import { awaitUpload } from "./pendingUploads";
import { onScreenProjectFolder } from "./machinePicker";
import { dispatchRefusalReason, wasDispatchFailureReported } from "./dispatchBinding";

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
  // The folder the project chip showed: the stub's own, else the conversation on screen (onScreenProjectFolder).
  const shown = row?.project_path || row?.git_root ? undefined : onScreenProjectFolder(store.currentConversation, store.machineRosterLive ? store.machineRoster : []);
  const opts = createOptionsFromStub(store, stubId, { projectPath: shown, gitRoot: shown, firstMessage: { content: text, clientId: "" } });
  const reopen = () => useInboxStore.getState().openCompose(text, { projectPath: opts.project_path || undefined, gitRoot: opts.git_root || undefined, agentType: row?.agent_type, ...(row?.target_device_id ? { deviceId: row.target_device_id } : {}) });
  // The server refuses a start with no folder (spawn.ts createFireAndForget): say so now, not after the uploads.
  if (!opts.project_path && !opts.git_root) {
    toast.error("Could not start it: pick the project the change goes into");
    reopen();
    return;
  }
  try {
    const ids = (await Promise.all(images.map((img) => img.storageId ?? awaitUpload(img.previewUrl)))).filter((x): x is string => !!x);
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
    // One toast in the server's reason, never its raw text: none when the dispatch failure toast already said it.
    if (!wasDispatchFailureReported(err)) toast.error(`Could not start it: ${lowerFirst(dispatchRefusalReason(humanizeConvexError(err, ""), "the server refused it"))}`);
    reopen();
  }
}

const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const freshSessionId = () => Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
