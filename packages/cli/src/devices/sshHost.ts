/**
 * What `cast devices ssh-host <device> [host]` was asked to do. A bare device
 * reads the saved host: an agent asking "how do I reach this box" must never
 * wipe the answer, so clearing takes its own flag.
 */
export type SshHostIntent =
  | { kind: "show" }
  | { kind: "set"; host: string }
  | { kind: "clear" }
  | { kind: "error"; message: string };

export function sshHostIntent(host: string | undefined, o: { clear?: boolean }): SshHostIntent {
  const given = host?.trim() ?? "";
  if (o.clear && given) return { kind: "error", message: "give a host or --clear, not both" };
  if (o.clear) return { kind: "clear" };
  if (given) return { kind: "set", host: given };
  return { kind: "show" };
}
