// What `cast send --status` and `--cancel` print. Loaded only by those two
// flags, so the printers stay off the boot graph every `cast` invocation pays
// for (bench/bootGraph.guard.test.ts).
import { c } from "./colors.js";

const STATUS_WORDS: Record<string, string> = {
  pending: "waiting",
  held: "held",
  unconfirmed: "unconfirmed",
  delivered: "delivered",
  failed: "failed",
  undeliverable: "undeliverable",
  cancelled: "cancelled",
};

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// One line per send, newest first: when it went, what became of it, when the
// daemon typed it in and when its delivery was confirmed.
export function printSendStatus(result: any, print: (text: string) => void, now: number): void {
  const to = `${c.cyan}${result.to_short_id}${c.reset}`;
  const sends: any[] = result.sends ?? [];
  if (sends.length === 0) {
    print(`No sends from this session to ${to}.`);
    return;
  }
  print(`Your last ${sends.length === 1 ? "send" : `${sends.length} sends`} to ${to}, newest first:`);
  for (const send of sends) {
    // "injected" is also the daemon's claim before it pastes: only a verified
    // paste reads as typed in.
    const state = send.status === "injected" ? (send.typed_in_at ? "typed in" : "sending") : STATUS_WORDS[send.status] ?? send.status;
    const color = send.status === "delivered" ? c.green : ["failed", "undeliverable", "cancelled"].includes(send.status) ? c.red : c.yellow;
    const times = [
      `sent ${ago(send.created_at, now)}`,
      send.typed_in_at ? `typed in ${ago(send.typed_in_at, now)}` : null,
      send.delivered_at ? `delivered ${ago(send.delivered_at, now)}` : null,
    ].filter(Boolean).join(", ");
    const tag = send.intent && send.intent !== "request" ? ` ${c.dim}[${send.intent === "inform" ? "fyi" : send.intent}]${c.reset}` : "";
    const reason = send.reason ? ` ${c.dim}(${send.reason})${c.reset}` : "";
    const ref = send.ref ? `  ${send.ref}` : "";
    print(`  ${color}${state.padEnd(14)}${c.reset}${times}${reason}${tag}${ref}  ${c.dim}${send.preview}${c.reset}`);
  }
}

export function printSendCancel(result: any, print: (text: string) => void): void {
  const sends: any[] = result.sends ?? [];
  if (sends.length === 0) print(`No undelivered sends from this session to ${c.cyan}${result.to_short_id}${c.reset}.`);
  for (const send of sends) {
    const color = send.outcome === "cancelled" ? c.green : c.yellow;
    print(`  ${color}${String(send.outcome).replace("_", " ").padEnd(16)}${c.reset}${send.ref}  ${c.dim}${send.preview}${c.reset}`);
  }
}
