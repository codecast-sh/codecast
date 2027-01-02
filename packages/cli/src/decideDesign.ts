// `cast decide --design`: the pictures and prototypes a design card is decided from (shared/contracts/designCard.ts).
//
// A picture goes up as a closed one (`cast image --closed`) and the server opens it for the people the card's own pages
// open for, so a screen on a card is never out to whoever holds its link. A page is the option's prototype, published
// the way --option-page publishes one.
import * as fs from "fs";
import * as path from "path";
import { closedPictureToken } from "@codecast/shared/contracts/closedPictures";
import { MAX_SHOTS, SHOT_TEXT_MAX, type DesignShot } from "@codecast/shared/contracts/designCard";
import { imageSize } from "./browser/shotFile.js";
import type { PublishDeps } from "./castApi.js";
import { webBaseUrl } from "./config/readLocalConfig.js";
import type { DecideOption } from "./decideCommand.js";
import { pageRefToSlug } from "./decidePages.js";
import { altTextFor, isRemoteTarget, prepareImage, uploadClosed } from "./imageCommand.js";

/** A picture as a spec writes it: a file or address, or one with its words. */
export type ShotRef = string | { src: string; alt?: string; label?: string; width?: number; height?: number };
type Design = { option: number | "today"; ref: string; label?: string };

/** `1=new.png :: Phone`, `2=prototype.html`, `today=now.png`, `today=none`. */
export function parseDesignArg(raw: string): Design {
  const m = raw.match(/^(\d+|today)\s*=\s*(.+?)(?:\s+::\s+(.+))?$/i);
  if (!m) throw new Error(`--design expects n=<picture|page> or today=<picture>, with ":: a few words" after it to label a picture (e.g. 1=new.png :: Phone), got "${raw}"`);
  const label = m[3]?.trim();
  return { option: m[1].toLowerCase() === "today" ? "today" : parseInt(m[1], 10) - 1, ref: m[2].trim(), ...(label ? { label } : {}) };
}

/** Whether a design is a page, by what it names: a published page, an html or markdown file, or a folder to publish. */
function isPageRef(ref: string): boolean {
  if (closedPictureToken(ref, webBaseUrl())) return false;
  if (pageRefToSlug(ref)) return true;
  if (isRemoteTarget(ref)) return false;
  return /\.(html?|md|markdown)$/i.test(ref) || (fs.existsSync(path.resolve(ref)) && fs.statSync(path.resolve(ref)).isDirectory());
}

/** What makes a picture ready for a card: a closed upload, or its address when it already is one. */
export type ShotUpload = (ref: string) => Promise<Pick<DesignShot, "src" | "width" | "height">>;

export const shotUploader = (deps: PublishDeps): ShotUpload => async (ref) => {
  if (closedPictureToken(ref, webBaseUrl())) return { src: ref };
  const size = imageSize((await prepareImage(ref)).bytes);
  const { url } = await uploadClosed(deps, ref);
  return { src: url, ...(size ?? {}) };
};

/**
 * Put the designs on their options, in place: pictures in the order given, and a page as the option's prototype. An
 * option that gets pictures loses the ones it had; one that gets only a page keeps them. Everything that can be refused
 * is, before anything is uploaded. Returns today's pictures when they were named (empty to take them off), and the urls
 * of the pages published, by option.
 */
export async function attachDesigns(
  optionList: DecideOption[],
  designArgs: string[],
  today: ShotRef[] | undefined,
  upload: ShotUpload,
  publish: (file: string) => Promise<{ slug?: string; url?: string }>,
): Promise<{ today_shots?: DesignShot[]; urls: Record<number, string | undefined> }> {
  const pictures = new Map<number | "today", ShotRef[]>();
  const pages = new Map<number, string>();
  optionList.forEach((o, i) => { if (o.shots) pictures.set(i, [...o.shots]); });
  if (today) pictures.set("today", [...today]);

  const renewed = new Set<number | "today">();
  for (const { option, ref, label } of designArgs.map(parseDesignArg)) {
    if (option !== "today" && (option < 0 || option >= optionList.length)) throw new Error(`--design ${option + 1}=${ref}: no option ${option + 1}.`);
    if (option !== "today" && isPageRef(ref)) {
      pages.set(option, ref);
      if (!pictures.has(option)) pictures.set(option, []);
      continue;
    }
    if (!renewed.has(option)) pictures.set(option, []);
    renewed.add(option);
    if (option !== "today" || ref !== "none") pictures.get(option)!.push({ src: ref, ...(label ? { label } : {}) });
  }

  const srcOf = (s: ShotRef) => (typeof s === "string" ? s : s.src);
  for (const [option, list] of pictures) {
    const whose = option === "today" ? "today" : `option ${option + 1}`;
    if (list.length > MAX_SHOTS) throw new Error(`--design: at most ${MAX_SHOTS} pictures for ${whose}.`);
    for (const ref of list.map(srcOf)) {
      if (option === "today" && isPageRef(ref)) throw new Error("--design today= takes a picture of the screen as it is now; a page is an option's prototype.");
      if (!isRemoteTarget(ref) && !closedPictureToken(ref, webBaseUrl()) && !fs.existsSync(path.resolve(ref))) throw new Error(`--design: no such file or page for ${whose}: ${ref}`);
    }
  }
  for (const ref of pages.values()) if (!pageRefToSlug(ref) && !fs.existsSync(path.resolve(ref))) throw new Error(`--design: no such file or page: ${ref}`);

  const shotsOf = (option: number | "today") => Promise.all((pictures.get(option) ?? []).map(async (given): Promise<DesignShot> => {
    const { src: ref, label, ...rest } = typeof given === "string" ? { src: given } as Exclude<ShotRef, string> : given;
    const named = option === "today" ? "Today" : optionList[option].label;
    const shot = await upload(ref).catch((err) => { throw new Error(`--design ${ref}: ${err instanceof Error ? err.message : err}`); });
    return { ...rest, ...shot, alt: rest.alt ?? `${named}: ${label ?? altTextFor(ref)}`.slice(0, SHOT_TEXT_MAX), ...(label ? { label } : {}) };
  }));
  const urls: Record<number, string | undefined> = {};
  for (const [option, ref] of pages) {
    const slug = pageRefToSlug(ref);
    const page = slug ? { slug, url: undefined } : await publish(ref);
    optionList[option] = { ...optionList[option], page_slug: page.slug };
    urls[option] = page.url;
  }
  for (const option of pictures.keys()) if (option !== "today") optionList[option] = { ...optionList[option], shots: await shotsOf(option) };
  return { ...(pictures.has("today") ? { today_shots: await shotsOf("today") } : {}), urls };
}
