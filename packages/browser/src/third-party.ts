/**
 * CLASS-009: what counts as a third-party file, and which font families a font style sheet serves. Both decide
 * whether a difference may be put down to a provider, so both err towards "not third party" and "no family".
 */

/**
 * The site a URL belongs to: its host's last two labels (`cdn.shop.example` → `shop.example`), or the whole host
 * for an IP address or a single-label host. Without the public suffix list, two sites under one multi-label suffix
 * (`a.co.uk`, `b.co.uk`) are taken for one: such a file is then first party and excuses nothing, never the reverse.
 */
export function siteOf(url: string): string | null {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    host = u.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
  if (host.startsWith('[') || /^\d+(\.\d+){3}$/.test(host)) return host;
  return host.split('.').slice(-2).join('.');
}

/** A font family name as compared: unquoted, lower case, single-spaced. */
export const familyKey = (name: string): string =>
  name
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .replace(/\s+/g, ' ')
    .toLowerCase();

export interface FontFaces {
  /** True when the sheet holds nothing but `@font-face` rules (and comments, `@charset`): it can change glyphs only. */
  fontOnly: boolean;
  /** Each `@font-face` rule: its family and the absolute URLs of its sources. */
  faces: { family: string; urls: string[] }[];
}

/** The `@font-face` rules of a style sheet served from `base`. */
export function fontFaces(css: string, base: string): FontFaces {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@charset\s+(['"])[^'"]*\1\s*;/gi, '');
  const faces: FontFaces['faces'] = [];
  const rest = text.replace(/@font-face\s*\{([^{}]*)\}/gi, (_m, body: string) => {
    const family = /(?:^|[;\s])font-family\s*:\s*([^;]+)/i.exec(body)?.[1];
    const urls: string[] = [];
    for (const m of body.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      try {
        urls.push(new URL(m[2]!.trim(), base).href);
      } catch {
        // A source the browser could not have loaded either.
      }
    }
    if (family && familyKey(family)) faces.push({ family: familyKey(family), urls });
    return '';
  });
  return { fontOnly: faces.length > 0 && rest.trim() === '', faces };
}
