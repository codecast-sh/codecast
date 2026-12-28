// A canvas's closed pictures on the phone: its document may load no outside
// address, so each one's source is swapped for the picture's own bytes, or for
// a grey box with the words people without access see everywhere else.
import { closedPictureOf, type ClosedPicture } from './closedPictures';

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function standIn(words: string, colors: { surface: string; text: string }): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="110" viewBox="0 0 360 110"><rect width="360" height="110" rx="8" fill="${colors.surface}"/><text x="180" y="59" font-family="sans-serif" font-size="12" text-anchor="middle" fill="${colors.text}">${xml(words)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, '%27')}`;
}

const IMG = /<img\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const SRC = /(\ssrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** The closed pictures `html` draws, each once. One that is only linked or written out stays as it is. */
export function closedPicturesDrawn(html: string): string[] {
  const tokens = [...html.matchAll(IMG)].map(([img]) => { const m = img.match(SRC); return closedPictureOf(m?.[2] ?? m?.[3] ?? m?.[4]); });
  return [...new Set(tokens.filter((token): token is string => !!token))];
}

/** `html` with the source of every closed picture it draws replaced by what may be drawn for it. */
export function fillClosedPictures(html: string, tokens: readonly string[], pictures: readonly ClosedPicture[], colors: { surface: string; text: string }): string {
  if (!tokens.length) return html;
  return html.replace(IMG, (img) => img.replace(SRC, (whole, name, double, single, bare) => {
    const token = closedPictureOf(double ?? single ?? bare);
    if (!token) return whole;
    const picture = pictures[tokens.indexOf(token)];
    const src = picture?.state === 'ready'
      ? picture.url
      : standIn(!picture || picture.state === 'loading' ? 'Loading picture' : picture.state === 'failed' ? 'This picture could not be loaded' : 'This picture is only for people in its workspace', colors);
    return `${name}"${src}"`;
  }));
}

/** `html` with every closed picture it draws replaced by a grey box saying why. For a canvas with a script: the picture
 *  opens with the reader's access, and code that could read it could put it in a link the reader then presses. */
export function coverClosedPictures(html: string, colors: { surface: string; text: string }): string {
  return html.replace(IMG, (img) => img.replace(SRC, (whole, name, double, single, bare) =>
    closedPictureOf(double ?? single ?? bare) ? `${name}"${standIn('Closed picture: not shown where a script runs', colors)}"` : whole));
}
