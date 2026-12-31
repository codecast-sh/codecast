// Slack files on mirrored lines. An image or video the installation's token
// can read is copied into storage and becomes a chat attachment; anything else
// becomes a link line, which recoverLinkedFiles turns back into the media once
// a token can read it.
import { openToken } from "./sealed";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import type { ChatAttachment } from "./chatAttachment";
import { slackApi } from "./slackApi";

const MAX_FILE_BYTES = 20 * 1024 * 1024;

const isMedia = (mime: string) => mime.startsWith("image/") || mime.startsWith("video/");

// A snippet or a pasted long message is text Slack keeps as a file: its words
// belong on the line itself. Slack answers a token that cannot read the file
// with its sign-in page, so HTML never counts as the file's text.
const MAX_TEXT_CHARS = 6_000;
const isText = (f: any) => f.mode === "snippet" || /^text\/(?!html)/.test(String(f.mimetype ?? ""));
const isReadableText = (contentType: string) => /^text\/(?!html)/.test(contentType);

// Slack keeps every file it hosts here. A file that lives elsewhere (Drive,
// Dropbox, a remote file an app registered) carries its own address in the same
// field, and an address that is not Slack's is never sent the bot token.
const SLACK_FILE_HOST = "files.slack.com";

/** Where the installation's token may be sent to read a file, or null for one Slack does not host. */
export function slackHostedUrl(f: any): string | null {
  if (f.is_external || f.mode === "external") return null;
  const raw = f.url_private_download || f.url_private;
  if (typeof raw !== "string" || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" && url.host === SLACK_FILE_HOST ? url.href : null;
}

/** Read a hosted file. A redirect is handed back, not followed, so the token stays on Slack's file host. The host is
 *  one constant name, so guardedFetch's checks on a host someone else chose have nothing to add here. */
const readHosted = async (install: Doc<"slack_installations">, url: string) =>
  fetch(url, { headers: { Authorization: `Bearer ${await openToken(install.bot_token, "slack")}` }, redirect: "manual" });

// Slack titles a pasted snippet "untitled": that names nothing, so the link
// reads as the kind of file instead.
export function fileLabel(f: any): string {
  const title = String(f.title || f.name || "").trim();
  if (title && !/^untitled(\.\w+)?$/i.test(title)) return title;
  return String(f.pretty_type || "").trim() || "file";
}

// Prose reads as prose; code keeps its fence and language.
function inlineText(f: any, text: string, label: string): string {
  const body = text.replace(/\s+$/, "");
  const cut = body.length > MAX_TEXT_CHARS ? `${body.slice(0, MAX_TEXT_CHARS)}…` : body;
  const lang = String(f.filetype ?? "");
  const block = lang === "text" || lang === "markdown" || lang === "" ? cut : `\`\`\`${lang}\n${cut}\n\`\`\``;
  const more = cut.length < body.length && f.permalink ? `\n📎 [${label}, full text](${f.permalink})` : "";
  return block + more;
}

export async function mirrorFiles(ctx: ActionCtx, install: Doc<"slack_installations">, files: any[]): Promise<{ attachments: ChatAttachment[]; extra: string[] }> {
  const attachments: ChatAttachment[] = [];
  const extra: string[] = [];
  for (const f of files ?? []) {
    if (!f || f.mode === "tombstone" || f.mode === "hidden_by_limit") continue;
    const mime = String(f.mimetype ?? "");
    const size = Number(f.size ?? 0);
    const url = slackHostedUrl(f);
    if (isMedia(mime) && url && size > 0 && size <= MAX_FILE_BYTES) {
      try {
        const resp = await readHosted(install, url);
        // A token without access to the file gets Slack's sign-in page back,
        // often as a 200: only real media bytes become an attachment.
        if (resp.ok && isMedia(resp.headers.get("content-type") ?? "")) {
          const blob = await resp.blob();
          const storageId = await ctx.storage.store(new Blob([await blob.arrayBuffer()], { type: mime }));
          attachments.push({
            storage_id: storageId,
            name: f.name ? String(f.name).slice(0, 120) : undefined,
            mime,
            width: typeof f.original_w === "number" ? f.original_w : undefined,
            height: typeof f.original_h === "number" ? f.original_h : undefined,
          });
          continue;
        }
      } catch {
        // fall through to a link line
      }
    }
    const label = fileLabel(f);
    if (isText(f) && url && size <= MAX_FILE_BYTES) {
      try {
        const resp = await readHosted(install, url);
        if (resp.ok && isReadableText(resp.headers.get("content-type") ?? "")) {
          const text = await resp.text();
          if (text.trim()) {
            extra.push(inlineText(f, text, label));
            continue;
          }
        }
      } catch {
        // fall through to a link line
      }
    }
    if (f.permalink) extra.push(`📎 [${label}](${f.permalink})`);
  }
  return { attachments, extra };
}

// The link line mirrorFiles leaves when a file could not be read, with the
// Slack file id its permalink carries (…slack.com/files/<user>/<file>/<name>).
const FILE_LINK_LINE = /^📎 \[.*\]\(https:\/\/[^/\s)]+\.slack\.com\/files\/[^/\s)]+\/(F[A-Z0-9]+)\/[^\s)]*\)$/;

export function slackFileLinkLines(content: string): Array<{ line: string; file_id: string }> {
  const out: Array<{ line: string; file_id: string }> = [];
  for (const line of content.split("\n")) {
    const m = FILE_LINK_LINE.exec(line);
    if (m) out.push({ line, file_id: m[1] });
  }
  return out;
}

// Every link line in a mirrored line's content that the token can now read:
// media becomes attachments and the line goes, text takes the line's place.
export async function recoverLinkedFiles(ctx: ActionCtx, install: Doc<"slack_installations">, content: string): Promise<{ attachments: ChatAttachment[]; content: string }> {
  const attachments: ChatAttachment[] = [];
  let rest = content;
  for (const { line, file_id } of slackFileLinkLines(content)) {
    const info = await slackApi(install.bot_token, "files.info", { file: file_id });
    if (!info.ok || !info.file) continue;
    const mirrored = await mirrorFiles(ctx, install, [info.file]);
    // Still only a link: the token cannot read it yet.
    if (mirrored.attachments.length === 0 && mirrored.extra.every((l) => slackFileLinkLines(l).length > 0)) continue;
    attachments.push(...mirrored.attachments);
    rest = rest.split("\n").flatMap((l) => (l === line ? mirrored.extra : [l])).join("\n");
  }
  return { attachments, content: rest.trim() };
}
