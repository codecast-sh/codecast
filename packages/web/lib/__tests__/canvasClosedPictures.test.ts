import { expect, test } from 'bun:test';
import { closedPicturesDrawn, fillClosedPictures } from '../canvasClosedPictures';

const at = (n: string) => `https://codecast.sh/i/${n.repeat(32)}`;
const colors = { surface: '#eee', text: '#333' };

test('a canvas gets the bytes of a picture the reader may open, and a box for one they may not', () => {
  const html = `<img src="${at('a')}"><img src="${at('b')}"><img src="https://x.test/open.png">`;
  const out = fillClosedPictures(html, closedPicturesDrawn(html), [{ state: 'ready', url: 'data:image/png;base64,AA' }, { state: 'refused' }], colors);
  expect(out).toContain('<img src="data:image/png;base64,AA">');
  expect(out).not.toContain('/i/');
  expect(decodeURIComponent(out)).toContain('This picture is only for people in its workspace');
  expect(out).toContain('https://x.test/open.png');
  // The stand-in sits inside a double-quoted attribute.
  expect(out.match(/src="[^"]*"/g)?.length).toBe(3);
});

test('only a drawn picture is replaced: a link to it and its written address stay as they are', () => {
  const link = `<a href="${at('a')}">open ${at('a')}</a>`;
  const html = `${link}<img alt="a > b" src='${at('a')}'><img src=${at('a')}>`;
  expect(closedPicturesDrawn(html)).toEqual(['a'.repeat(32)]);
  expect(closedPicturesDrawn(link)).toEqual([]);
  const out = fillClosedPictures(html, closedPicturesDrawn(html), [{ state: 'ready', url: 'data:image/png;base64,AA' }], colors);
  expect(out).toBe(`${link}<img alt="a > b" src="data:image/png;base64,AA"><img src="data:image/png;base64,AA">`);
});
