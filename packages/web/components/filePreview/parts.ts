// The parts of an Office package (a .docx, a .pptx) and how they point at each other: relationships and the paths
// they name. Shared by every reader of one, so that none of them walks a target out of the zip on its own.
import { PREVIEW_MAX_HREF, PREVIEW_MAX_RELS } from "./limits";
import { unescape } from "./unescape";
import type { Scanner } from "./xml";

export type Rel = { target: string; external: boolean; type: string };

/** The relationships of a part, and whether some were left out for want of room (a lookup that finds none then says the file was cut). */
export type Rels = Map<string, Rel> & { over?: boolean };

/** The relationships of a part: id to target. Only as many as a file can use are kept. */
export function readRels(sc: Scanner): Rels {
  const rels: Rels = new Map<string, Rel>();
  while (sc.next()) {
    if (sc.type !== 1 || sc.name !== "Relationship") continue;
    const id = sc.attr("Id");
    const target = sc.attr("Target");
    if (id === undefined || target === undefined) continue;
    if (rels.size >= PREVIEW_MAX_RELS) {
      rels.over = true;
      continue;
    }
    if (target.length > PREVIEW_MAX_HREF * 2) continue;
    rels.set(id, { target: unescape(target), external: sc.attr("TargetMode") === "External", type: sc.attr("Type") ?? "" });
  }
  return rels;
}

/** The path in the zip a relationship of a part points to, or undefined for one that points out of the zip. */
export function partPath(dir: string, target: string): string | undefined {
  const segments = target.startsWith("/") ? [] : dir.split("/").filter(Boolean);
  for (const s of target.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") {
      if (!segments.pop()) return undefined;
    } else segments.push(s);
    if (segments.length > 32) return undefined;
  }
  return segments.join("/");
}

/** A target as the zip names its part: a percent-encoded address (a space is `%20`) is decoded; one that is not valid encoding is left as it is. */
export function decodedTarget(target: string): string {
  if (!target.includes("%")) return target;
  try {
    return decodeURIComponent(target);
  } catch {
    return target;
  }
}

/** The targets of every relationship of a type, each once. */
export const relsOfType = (rels: Map<string, Rel>, type: string): string[] => {
  const targets = new Set<string>();
  for (const rel of rels.values()) if (!rel.external && rel.type.endsWith(`/${type}`)) targets.add(rel.target);
  return [...targets];
};

/** The relationship of a type: officeDocument, styles, numbering, footnotes, slide. */
export const relOfType = (rels: Map<string, Rel>, type: string): string | undefined => {
  for (const rel of rels.values()) if (!rel.external && rel.type.endsWith(`/${type}`)) return rel.target;
  return undefined;
};

/** A part's text by its byte order mark: UTF-16 as older tools and some converters write it, else UTF-8. */
export function decodePart(data: Uint8Array): string {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data.subarray(2));
  return new TextDecoder().decode(data);
}
