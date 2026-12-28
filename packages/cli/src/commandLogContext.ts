// What the daemon's "Executing command" and "[CMD]" log lines say about a command's arguments: the conversation it
// acts on and who asked for it, and nothing else. A kill used to log only its command id, so finding what tore a
// session down meant dumping daemon_commands from prod. A folder, a path or a search text is never part of it.
export function commandLogContext(args: string | undefined): string {
  if (!args) return "";
  try {
    const parsed = JSON.parse(args);
    const conv = typeof parsed?.conversation_id === "string" ? ` conv=${parsed.conversation_id.slice(0, 12)}` : "";
    const cause = typeof parsed?.cause === "string" ? ` cause=${parsed.cause}` : "";
    return conv + cause;
  } catch {
    return "";
  }
}
