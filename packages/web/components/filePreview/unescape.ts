// Text a file wrote in XML, unescaped. Shared by every reader of an Office file (workbook, document).
// A reader never unescapes more than it keeps: see unescapeUpTo.

export const unescape = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
    if (e === "lt") return "<";
    if (e === "gt") return ">";
    if (e === "amp") return "&";
    if (e === "quot") return '"';
    if (e === "apos") return "'";
    const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    // A number past the last code point is not a character, and String.fromCodePoint would throw on it.
    return Number.isInteger(code) && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
  });
/**
 * The first `max` characters of a text a file wrote, unescaped. A file can spend 240 KB on 47 MB of `&lt;`, so the
 * raw text is cut before it is unescaped: ten raw characters a kept one cover every entity but one written with
 * leading zeros. A cut inside an entity drops the half entity, so no `&#x4` is left in what is kept.
 */
export function unescapeUpTo(raw: string, max: number): string {
  if (max <= 0) return "";
  const room = max * 10;
  let s = raw;
  if (s.length > room) {
    s = s.slice(0, room);
    const at = s.lastIndexOf("&");
    if (at >= 0 && /^&#?[0-9a-z]*$/i.test(s.slice(at))) s = s.slice(0, at);
  }
  const out = unescape(s);
  if (out.length <= max) return out;
  // Whole characters only: a cut between the halves of a surrogate pair would leave half a character.
  const last = out.charCodeAt(max - 1);
  return out.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
