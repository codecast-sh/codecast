// A canvas's closed pictures on the phone: its document may load no outside
// address, so each one's address is swapped for the picture's own bytes, or for
// a grey box with the words people without access see everywhere else.
import type { ClosedPicture } from '@codecast/web/lib/closedPictures';

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

function standIn(words: string, colors: { surface: string; text: string }): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="110" viewBox="0 0 360 110"><rect width="360" height="110" rx="8" fill="${colors.surface}"/><text x="180" y="59" font-family="sans-serif" font-size="12" text-anchor="middle" fill="${colors.text}">${xml(words)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg).replace(/'/g, '%27')}`;
}

/** `html` with every closed picture address in `addresses` replaced by what may be drawn for it. */
export function fillClosedPictures(html: string, addresses: readonly string[], pictures: readonly ClosedPicture[], colors: { surface: string; text: string }): string {
  return addresses.reduce((out, address, i) => {
    const picture = pictures[i];
    const src = picture?.state === 'ready'
      ? picture.url
      : standIn(!picture || picture.state === 'loading' ? 'Loading picture' : picture.state === 'failed' ? 'This picture could not be loaded' : 'This picture is only for people in its workspace', colors);
    return out.split(address).join(src);
  }, html);
}
