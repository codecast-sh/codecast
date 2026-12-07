// The row the daemon writes into a conversation when it stops delivering a
// message (TMUX_PASTE_WRITE_CAP in cli/tmuxDeliveryJournal). It carries the
// whole message, so the person reading the session can see what never landed
// and send it again, and whether any write was submitted, which decides what
// the row may claim: a write the daemon never pressed Enter on cannot have
// reached the agent, while a submitted one may have run without echoing.
//
// The first line is a plain sentence, so an agent reading the transcript and a
// client that predates this format both read the outcome before the payload.
// The terminal screen the daemon saw when it stopped, when it could read one,
// sits before the message block, so a client that predates it still finds the
// message and the reader sees what the pane showed (a password prompt, a menu).

export const DELIVERY_FAILED_SUBTYPE = "delivery_failed";

export type DeliveryFailedNotice = {
  writes: number;
  /** Whether any write got an Enter. Null on rows written before this was recorded. */
  submitted: boolean | null;
  message: string;
  /** False when the row kept only a prefix of the message (rows before this format). */
  complete: boolean;
  /** The pane's last rows when delivery stopped; absent when none was captured (and on older rows). */
  screen?: string;
};

export function deliveryFailedSentence(n: Pick<DeliveryFailedNotice, "writes" | "submitted">): string {
  if (n.submitted === false) {
    return `This message never reached the agent: it was written into the terminal ${n.writes} times, never appeared at the prompt, and was never submitted. Delivery stopped.`;
  }
  if (n.submitted) {
    return `This message was submitted into the terminal but the transcript never echoed it, after ${n.writes} writes. Delivery stopped; the agent may have run it more than once.`;
  }
  return `This message was written into the terminal ${n.writes} times and the transcript never echoed it. Delivery stopped; the agent may have taken it.`;
}

const SCREEN_OPEN = "<terminal-screen>\n";
const SCREEN_CLOSE = "\n</terminal-screen>\n\n";

export function formatDeliveryFailedNotice(n: { writes: number; submitted: boolean; message: string; screen?: string }): string {
  const screen = n.screen?.trim() ? `${SCREEN_OPEN}${n.screen.replace(/\n+$/, "")}${SCREEN_CLOSE}` : "";
  return `${deliveryFailedSentence(n)}\n\n${screen}<delivery-failed writes="${n.writes}" submitted="${n.submitted}">\n${n.message}\n</delivery-failed>`;
}

// The screen block, when there is one: from its opening after the sentence to
// the close that the message block follows. Null when the row has none.
function screenBlock(content: string): { screen: string; rest: number } | null {
  const start = content.indexOf(`\n\n${SCREEN_OPEN}`);
  if (start < 0) return null;
  const close = content.indexOf(`${SCREEN_CLOSE}<delivery-failed `, start);
  if (close < 0) return null;
  return { screen: content.slice(start + 2 + SCREEN_OPEN.length, close), rest: close + SCREEN_CLOSE.length };
}

// The prose rows the daemon wrote before this format: a 200 character,
// whitespace-flattened prefix of the message after "Message: ".
const LEGACY_RE = /^A message to this session was written into its terminal (\d+) times and its transcript never echoed it exactly[^]*?Message: ([^]*)$/;

export function parseDeliveryFailedNotice(content: string | null | undefined): DeliveryFailedNotice | null {
  if (!content) return null;
  const shot = screenBlock(content);
  const from = shot?.rest ?? 0;
  const open = content.slice(from).match(/<delivery-failed writes="(\d+)" submitted="(true|false)">\n/);
  if (open && open.index !== undefined) {
    const start = from + open.index + open[0].length;
    const end = content.lastIndexOf("\n</delivery-failed>");
    if (end < start) return null;
    return { writes: Number(open[1]), submitted: open[2] === "true", message: content.slice(start, end), complete: true, ...(shot?.screen ? { screen: shot.screen } : {}) };
  }
  const legacy = content.match(LEGACY_RE);
  if (!legacy) return null;
  const message = legacy[2].replace(/…$/, "");
  return { writes: Number(legacy[1]), submitted: null, message, complete: message.length === legacy[2].length };
}
