// Why `cast trigger update` changed nothing, by the status the server names.
// An ended trigger takes no edit and no completion, so pointing it at
// `cast trigger complete --again-in` cost a turn on a refusal (jx7b9eg:2375).
// A server older than the status field gets the message that covers both.
export function triggerUpdateRefusal(id: string, status: string | undefined): string {
  const running = `a running trigger takes --prompt, --title, --every and --precheck alone. To look again after the run you are in: cast trigger complete ${id} --again-in 30m`;
  if (status === "running") return `${id} was not updated: it is running, and ${running}`;
  if (status) return `${id} was not updated: it is ${status}, and an ended trigger takes no edits. To look again, arm a new one: cast trigger add "<prompt>" --in 30m (cast trigger show ${id} has its prompt)`;
  return `${id} was not updated: only a scheduled or paused trigger takes this edit, and ${running} (cast trigger show ${id} says which it is)`;
}
