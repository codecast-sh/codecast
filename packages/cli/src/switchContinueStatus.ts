// The heartbeat must stay cheap before the daemon loads its restart queue.
type Queue = { readonly waiting: string[] };
const running = new Set<Queue>();

export function trackSwitchQueue(queue: Queue) {
  running.add(queue);
}

export function untrackSwitchQueue(queue: Queue) {
  running.delete(queue);
}

export function waitingForRestart(): string[] {
  return Array.from(running).flatMap(queue => queue.waiting);
}
