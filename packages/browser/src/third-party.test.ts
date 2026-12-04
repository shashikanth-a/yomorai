import { describe, expect, it } from 'vitest';
import { thirdPartyRecord } from './executor.ts';
import { fontFaces, siteOf } from './third-party.ts';

describe('third-party files', () => {
  it('[CLASS-009] a file is third party only on another registrable domain: a first-party CDN, listed or not, is not', () => {
    expect(siteOf('https://cdn.shop.example/fonts/a.css')).toBe('shop.example');
    expect(siteOf('https://www.shop.example/')).toBe(siteOf('https://static.assets.shop.example/x.woff2'));
    expect(siteOf('https://fonts.example-cdn.com/css2?family=A')).toBe('example-cdn.com');
    expect(siteOf('http://127.0.0.1:4100/a.css')).toBe('127.0.0.1');
    expect(siteOf('http://localhost:3000/')).toBe('localhost');
    expect(siteOf('data:text/css,')).toBeNull();
    expect(siteOf('not a url')).toBeNull();
  });

  it('[CLASS-009] reads the families a font style sheet serves, and tells a sheet of font faces only from any other', () => {
    const css = `/* latin */
@font-face { font-family: 'Display Sans'; font-style: normal; src: url(https://fonts.example-cdn.com/s/display/v8.woff2) format('woff2'); unicode-range: U+0000-00FF; }
@font-face { font-family: "Display Sans"; src: url("../s/display/v8-ext.woff2") format('woff2'); }`;
    const faces = fontFaces(css, 'https://fonts.example-cdn.com/css/display.css');
    expect(faces.fontOnly).toBe(true);
    expect(faces.faces).toEqual([
      { family: 'display sans', urls: ['https://fonts.example-cdn.com/s/display/v8.woff2'] },
      { family: 'display sans', urls: ['https://fonts.example-cdn.com/s/display/v8-ext.woff2'] },
    ]);
    // A widget's style sheet that also declares a font still styles other things: it is not font faces only.
    expect(fontFaces(css + ' .chat { background: red }', 'https://w.example/').fontOnly).toBe(false);
    expect(fontFaces('.chat { color: red }', 'https://w.example/')).toEqual({ fontOnly: false, faces: [] });
  });

  it('[CLASS-009] records the first files by URL whatever order they arrived in, with the families each serves, and counts the rest', () => {
    const sheet = (n: number) => ({ url: `https://fonts.example-cdn.com/css/${String(n).padStart(3, '0')}.css`, kind: 'stylesheet' as const, sha256: 'a'.repeat(64) });
    const files = Array.from({ length: 60 }, (_, i) => sheet(i));
    const forward = thirdPartyRecord(files);
    const backward = thirdPartyRecord([...files].reverse());
    expect(forward).toEqual(backward);
    expect(forward.thirdParty).toHaveLength(50);
    expect(forward.thirdParty.at(-1)!.url).toBe(sheet(49).url);
    expect(forward.overLimit).toBe(10);
    // One URL loaded twice with the same content is one entry; a file that could not be read is no entry.
    expect(thirdPartyRecord([sheet(1), sheet(1), null]).thirdParty).toHaveLength(1);

    const woff = 'https://fonts.example-cdn.com/s/display/v8.woff2';
    const fontCss = {
      url: 'https://fonts.example-cdn.com/css2?family=Display',
      kind: 'stylesheet' as const,
      sha256: 'b'.repeat(64),
      faces: fontFaces(`@font-face { font-family: Display; src: url(${woff}); }`, 'https://fonts.example-cdn.com/'),
    };
    const widget = { url: 'https://widgets.example-chat.com/w.css', kind: 'stylesheet' as const, sha256: 'c'.repeat(64), faces: fontFaces('.w { color: red }', 'https://widgets.example-chat.com/') };
    const font = { url: woff, kind: 'font' as const, sha256: 'd'.repeat(64) };
    const orphan = { url: 'https://other.example-cdn.net/x.woff2', kind: 'font' as const, sha256: 'e'.repeat(64) };
    expect(thirdPartyRecord([widget, orphan, font, fontCss]).thirdParty).toEqual([
      { url: fontCss.url, kind: 'stylesheet', sha256: fontCss.sha256, families: ['display'] },
      { url: woff, kind: 'font', sha256: font.sha256, families: ['display'] },
      { url: orphan.url, kind: 'font', sha256: orphan.sha256 },
      { url: widget.url, kind: 'stylesheet', sha256: widget.sha256 },
    ]);
  });
});
