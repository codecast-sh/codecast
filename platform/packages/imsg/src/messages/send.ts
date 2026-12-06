import * as fs from "fs";
import * as path from "path";
import { canReadAppleScript, runAppleScript } from "./applescript";
import { canonicalAddress } from "./addresses";
import { canRead, chatsWithAddress, messagesDir, type Chat } from "./archive";

// The one way a message leaves: Messages.app, driven by AppleScript, sends
// it as the person signed into this Mac. There is no other sanctioned path.
// An existing chat is addressed by its guid so a group and a direct thread
// take the same route; a brand new address goes through the account for the
// service asked for. Text travels as an argument, never inside the script,
// so quotes and newlines cannot break it.

export type SendService = "iMessage" | "SMS";

export interface SendTarget {
  /** The chat guid when the thread already exists on this Mac. */
  chatGuid: string | null;
  /** The address for a thread that does not exist yet, or the fallback for a direct chat Messages has not loaded. */
  address: string | null;
  service: SendService;
  label: string;
}

// One script for every send. An existing chat is looked up by guid; a chat
// the archive has but Messages.app has not loaded fails that lookup with
// -1728, and a direct chat then goes to its participant on an account of the
// same service (a group never does: there is no one address to fall back to).
// `phase` records whether anything was handed to Messages, so a failure says
// whether a retry is safe. Ported from openclaw/imsg (MIT, Peter Steinberger).
export const SEND = `
on participantFor(theAddress, theService)
  tell application "Messages"
    if theService is "SMS" then
      set theAccount to 1st account whose service type = SMS
    else
      set theAccount to 1st account whose service type = iMessage
    end if
    return participant theAddress of theAccount
  end tell
end participantFor

on run argv
  set theText to item 1 of argv
  set theFile to item 2 of argv
  set theChat to item 3 of argv
  set theAddress to item 4 of argv
  set theService to item 5 of argv
  set phase to "not_started"
  try
    tell application "Messages"
      if theChat is not "" then
        try
          set target to chat id theChat
        on error lookupMessage number lookupNumber
          if lookupNumber is not -1728 or theAddress is "" then error lookupMessage number lookupNumber
          set target to my participantFor(theAddress, theService)
        end try
      else
        set target to my participantFor(theAddress, theService)
      end if
      if theText is not "" then
        set phase to "may_have_completed"
        send theText to target
      end if
      if theFile is not "" then
        set phase to "may_have_completed"
        send (POSIX file theFile as alias) to target
      end if
    end tell
    return "ok"
  on error errorMessage number errorNumber
    return phase & tab & errorNumber & tab & errorMessage
  end try
end run`;

/** Why a send failed, and whether anything reached Messages before it did. */
export class SendError extends Error {
  constructor(
    readonly disposition: "not_started" | "may_have_completed",
    readonly code: number,
    detail: string,
  ) {
    super(
      disposition === "not_started"
        ? `Not sent: Messages refused before anything went out (${code}: ${detail}). Safe to retry once the cause is fixed.`
        : `Messages failed partway (${code}: ${detail}). It may have been sent; check Messages before retrying.`,
    );
  }
}

/** Where Messages.app reads attachments from reliably; files elsewhere can hit its sandbox. */
export function stagingDir(): string {
  return path.join(messagesDir(), "Attachments", "imsg");
}

/** Copy a file into Messages' attachments folder, keeping its name, and return the copy's path. */
export function stageAttachment(file: string): string {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) throw new Error(`No such file: ${abs}`);
  const dir = path.join(stagingDir(), crypto.randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, path.basename(abs));
  fs.copyFileSync(abs, dest);
  return dest;
}

/** Where a message to a chat or an address goes. The archive decides the
 *  service when it can see a thread; otherwise iMessage unless told SMS. */
export function targetFor(chat: Chat | null, address: string | null, opts: { sms?: boolean } = {}): SendTarget {
  // A direct thread forced to SMS goes by address through the SMS account: a
  // chat guid already names its service, so it cannot carry the other one.
  if (chat && opts.sms && !chat.isGroup && chat.service !== "SMS") {
    return { chatGuid: null, address: chat.identifier, service: "SMS", label: chat.identifier };
  }
  if (chat) {
    // A direct chat carries its address too, for when Messages has not loaded the chat.
    const fallback = chat.isGroup ? null : canonicalAddress(chat.identifier);
    return { chatGuid: chat.guid, address: fallback, service: chat.service === "SMS" ? "SMS" : "iMessage", label: chat.name ?? chat.identifier };
  }
  if (!address) throw new Error("Nowhere to send: give a chat id, an address, or a contact name");
  const canonical = canonicalAddress(address);
  if (!canonical) throw new Error(`"${address}" is not a phone number or an email address`);
  const known = canRead().ok ? chatsWithAddress(canonical).find((c) => !c.isGroup) : undefined;
  if (known && !opts.sms) return targetFor(known, null);
  return { chatGuid: null, address: canonical, service: opts.sms ? "SMS" : "iMessage", label: canonical };
}

/** Text, a file, or both, in one AppleScript run. Throws SendError when Messages refuses. */
export async function sendMessage(target: SendTarget, body: { text?: string | null; file?: string | null }): Promise<void> {
  const text = body.text?.trim() ? body.text : "";
  if (!text && !body.file) throw new Error("Nothing to send");
  const file = body.file ? stageAttachment(body.file) : "";
  const out = await runAppleScript(SEND, [text, file, target.chatGuid ?? "", target.address ?? "", target.service]);
  if (out === "ok") return;
  const [disposition, code, ...detail] = out.split("\t");
  throw new SendError(disposition === "not_started" ? "not_started" : "may_have_completed", Number(code) || 0, detail.join(" ") || "unknown error");
}

export { canReadAppleScript as canDriveMessages };
