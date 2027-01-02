import { distinctDeviceNames, formatMachineSwitchNotice, type DeviceNameSource } from "@codecast/shared/contracts";
import { navPromptField } from "../userMessagesFilter";

type NamedMachine = DeviceNameSource & { device_id: string; hostname?: string | null };

/**
 * Transcript divider for a box switch, inserted the moment the picker fires —
 * same shape as switchSessionAgent's agent-switch notice. Blank sessions skip
 * it (nothing to divide). The destination daemon may later inject a longer
 * reorientation notice; the timeline folds the two into one rule. Two machines
 * that share a name ("Cloud Linux") are told apart by their hostnames.
 */
export async function insertMachineSwitchDivider(
  ctx: { db: any },
  conv: any,
  opts: { to: NamedMachine; from?: NamedMachine | null; why?: string },
): Promise<void> {
  if (conv.message_count === 0) return;
  const names = distinctDeviceNames([opts.to, ...(opts.from && opts.from.device_id !== opts.to.device_id ? [opts.from] : [])]);
  const label = (d: NamedMachine) => { const n = names.get(d.device_id)!; return n.host ? `${n.name} (${n.host})` : n.name; };
  const toLabel = label(opts.to);
  const fromLabel = opts.from && names.has(opts.from.device_id) ? label(opts.from) : undefined;
  const notice = formatMachineSwitchNotice({
    toLabel,
    fromLabel: fromLabel && fromLabel !== toLabel ? fromLabel : undefined,
    why: opts.why,
  });
  await ctx.db.insert("messages", {
    conversation_id: conv._id,
    role: "user",
    content: notice,
    subtype: "machine_switch",
    message_uuid: crypto.randomUUID(),
    timestamp: Date.now(),
    ...navPromptField({ role: "user", content: notice, subtype: "machine_switch" }),
  });
  await ctx.db.patch(conv._id, {
    message_count: (conv.message_count ?? 0) + 1,
    last_message_role: "user",
    updated_at: Date.now(),
  });
}
