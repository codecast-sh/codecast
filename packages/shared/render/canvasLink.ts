// A link out of a live canvas. The canvas's script can ask for any address, and
// a press that moved a slider looks the same to the browser as one on a link,
// so neither client opens what it is asked for: it shows the address in its own
// control, outside the canvas, and pressing that opens it.

/** A press this soon after the control appears was aimed at what stood there before it. */
export const CANVAS_LINK_SETTLE_MS = 500;

/** What the control shows for an address: `site` is where it goes and is never cut short, `rest` may be. Null for an
 *  address a canvas may not ask for. `url` is as the browser spells it (its own `href`), which leaves no odd characters. */
export function canvasLinkShown(url: string): { site: string; rest: string } | null {
  const web = /^https?:\/\/(?:[^/?#\\]*@)?([^/?#\\@\s]+)([/?#]\S*)?$/i.exec(url);
  if (web) return { site: web[1]!, rest: web[2] === "/" ? "" : web[2] ?? "" };
  const other = /^((?:mailto|tel):[^?\s]+)(\?\S*)?$/i.exec(url);
  return other && { site: other[1]!, rest: other[2] ?? "" };
}
