import { isRefusedDispatchError } from "../store/mutativeMiddleware";
import { useInboxStore, isConvexId } from "../store/inboxStore";
import { toastWriteError } from "./dispatchBinding";

/**
 * A blank session moved to another folder or machine (the composer's project
 * switch), as one reconfigureSession. `path` is the folder it moves to, absent
 * for a machine-only move. `args` builds the reconfigureSession payload at send
 * time, since the pickers it reads can change while a stub's create is in flight.
 */
export async function commitProjectSwitch(o: {
  id: string;
  path?: string;
  dropClaudeProfile: boolean;
  args: () => Record<string, unknown>;
}): Promise<void> {
  const store = useInboxStore.getState();
  let convexId = isConvexId(o.id) ? o.id : store.getConvexId(o.id);
  if (!convexId) {
    // A stub shows the pick at once. Its create carries it, or, when the create
    // went out before the pick, the reconcile after it does as one
    // reconfigureSession (pendingLaunchReconfigure), also after a reload.
    if (o.path !== undefined) store.updateSessionProject(o.id, o.path);
    if (o.dropClaudeProfile) store.setConversationClaudeProfile(o.id, null);
    const creating = store.awaitSessionCreate(o.id);
    if (!creating) return;
    convexId = await creating.catch(() => undefined);
    // The machine is what the reconcile does not carry; it follows the create.
    const machine = convexId ? machineArgs(o.args()) : null;
    if (!convexId || !machine) return;
    await useInboxStore.getState().convCommand(convexId, "reconfigureSession", machine).catch((err) => {
      if (isRefusedDispatchError(err)) toastWriteError(err, "Failed to switch project");
    });
    return;
  }
  // One write: the command paints the folder and the profile it drops in its
  // own draft, so a refusal takes both back with it, also one that comes only
  // when the outbox replays a send that timed out, and also after a reload.
  await useInboxStore.getState().convCommand(convexId, "reconfigureSession", o.args()).catch((err) => {
    if (isRefusedDispatchError(err)) toastWriteError(err, "Failed to switch project");
  });
}

const MACHINE_KEYS = ["target_device_id", "cloud_device_id", "cloud_workspace", "cloud_start_from", "isolated"];

function machineArgs(args: Record<string, unknown>): Record<string, unknown> | null {
  const out = Object.fromEntries(MACHINE_KEYS.filter((k) => args[k] !== undefined).map((k) => [k, args[k]]));
  return Object.keys(out).length > 0 ? out : null;
}
