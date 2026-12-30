// The pages a decision command publishes with its card or attaches to it, and what it says about who can open them.
import * as fs from "fs";
import * as path from "path";
import { pageShareUrl } from "@codecast/shared/entities";
import { apiPost, type PublishDeps } from "./castApi.js";
import { fail, type DecideOption } from "./decideCommand.js";
import { parseOptionPageArg } from "./decideOptions";
import { buildPublishPayload, sendFiles } from "./publish.js";

// An option page reference that is already published: a codecast page url
// (…/a/<slug>) or a bare slug. Anything else is a file to publish. A path
// that exists on disk is always a file, so a file named like a slug still
// publishes.
export function pageRefToSlug(ref: string): string | null {
  if (fs.existsSync(path.resolve(ref))) return null;
  const fromUrl = ref.match(/^https?:\/\/[^/]+\/a\/([A-Za-z0-9_-]+)(?:[?#].*)?$/);
  if (fromUrl) return fromUrl[1];
  if (/^[A-Za-z0-9_-]{6,}$/.test(ref) && !/\.(html?|md|markdown|txt)$/i.test(ref)) return ref;
  return null;
}

// Option pages (the-line.md L6): `--option-page n=file` flags and `page` on
// spec options. A file publishes through the same path --report uses (one
// publish per option, session_ref set); an existing slug or url is kept as
// its slug. Returns the urls to print, by option index; the options are
// patched in place with page_slug and stripped of `page` so the wire shape
// matches the server validator.
export async function attachOptionPages(
  optionList: DecideOption[],
  pageArgs: string[],
  publish: (file: string) => Promise<{ slug?: string; url?: string }>,
): Promise<Record<number, string | undefined>> {
  const refs = new Map<number, string>();
  optionList.forEach((o, i) => {
    if (o.page) refs.set(i, o.page);
  });
  for (const raw of pageArgs) {
    const { index, file } = parseOptionPageArg(raw);
    if (index < 0 || index >= optionList.length) throw new Error(`--option-page ${raw}: no option ${index + 1}.`);
    refs.set(index, file);
  }
  const urls: Record<number, string | undefined> = {};
  for (const [index, ref] of refs) {
    const slug = pageRefToSlug(ref);
    let pageSlug: string | undefined = slug ?? undefined;
    if (!slug) {
      if (!fs.existsSync(path.resolve(ref))) throw new Error(`--option-page: no such file or page: ${ref}`);
      const published = await publish(ref);
      pageSlug = published.slug;
      urls[index] = published.url;
    }
    const { page: _page, ...rest } = optionList[index];
    optionList[index] = { ...rest, page_slug: pageSlug };
  }
  return urls;
}

// A report is a file to publish, or a page already published (its codecast
// url or slug), attached as it is, the way --option-page attaches one.
//
// A page this creates opens only for its owner and the card's team. An open one
// published from this path before is updated, and the server may close it when
// the decision is posted; expiry and other locks can still prevent opening it. A closed one is updated
// only for the session that filed it, and any other gets a new page.
// `open` (--public) opens the page to anyone with the link.
export async function publishReport(deps: PublishDeps, file: string, sessionId: string, open: boolean): Promise<{ slug?: string; url?: string; card_only?: boolean }> {
  const existing = pageRefToSlug(file);
  if (existing) return { slug: existing, url: /^https?:\/\//.test(file) ? file : undefined };
  const absPath = path.resolve(file);
  if (!fs.existsSync(absPath)) fail(`No such report file: ${file}`);
  const payload = buildPublishPayload(absPath);
  await sendFiles(deps, payload);
  const result = await apiPost(
    deps,
    "/cli/artifacts/publish",
    {
      title: payload.title,
      source_path: payload.source_path,
      ...(payload.kind ? { kind: payload.kind } : {}),
      ...(payload.content !== undefined ? { content: payload.content } : {}),
      ...(payload.files ? { files: payload.files } : {}),
      session_ref: sessionId,
      access: { card_only: !open },
    },
    { exitOnError: false }
  ).catch((err) => fail(`Report publish failed: ${err instanceof Error ? err.message : err}`));
  return { slug: result?.slug, url: result?.url, card_only: result?.card_only };
}

/** Who the card's pages open for: a line for the ones just published from a file, one for every page the server says
 *  is still open (`open`), and one for those attached by link or slug that are not (`shut`). Null when there is nothing to say. */
export function pageAccessLine(published: Array<{ slug?: string; url?: string; card_only?: boolean }>, asked: boolean, open: string[] = [], shut: string[] = []): string | null {
  const files = published.filter((p) => p.card_only !== undefined);
  // Published open, before the decision was posted.
  const before = files.filter((p) => !p.card_only);
  const notOpen = before.filter((p) => !p.slug || !open.includes(p.slug));
  const publicUrls = before.flatMap((p) => p.slug && open.includes(p.slug) ? [p.url ?? pageShareUrl(p.slug)] : []);
  const lines: string[] = [];
  if (files.length && !before.length) lines.push("  Page opens for: you, this card's team (a personal card has none) and anyone it asks, signed in. For anyone else: --public.");
  if (notOpen.length) lines.push(`  Published from its file before: ${notOpen.map((p) => p.url).join(", ")}. The link alone did not open it when the decision was posted. Check its access settings and expiry before sharing it.`);
  if (asked && publicUrls.length) lines.push(`  Published pages open to anyone with the link (--public): ${publicUrls.join(", ")}.`);
  if (open.length && !asked) lines.push(`  Page stays open to anyone with the link, later versions too: ${open.map(pageShareUrl).join(", ")}. For a page only this card's team can open, attach the file itself, not a link, under a file name never published before.`);
  if (shut.length && asked) lines.push(`  --public opens the pages this command publishes from a file. Attached as already published, and still closed: ${shut.map(pageShareUrl).join(", ")}. To open one to anyone with the link: cast publish set ${shut[0]} --public. A password on it stays.`);
  return lines.join("\n") || null;
}

/** The pages this command gave the decision that the server says anyone with the link can open, now that it is posted,
 *  and those attached by link or slug that the link alone does not open. */
export function attachedPages(result: { open_pages?: string[] }, given: Array<string | undefined>, published: Array<{ slug?: string; card_only?: boolean }>): { open: string[]; shut: string[] } {
  const fromFile = new Set(published.filter((p) => p.card_only !== undefined).map((p) => p.slug));
  const attached = [...new Set(given)].filter((slug): slug is string => !!slug);
  const isOpen = (slug: string) => !!result.open_pages?.includes(slug);
  return { open: attached.filter(isOpen), shut: attached.filter((slug) => !isOpen(slug) && !fromFile.has(slug)) };
}
