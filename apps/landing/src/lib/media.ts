/**
 * The two videos on the landing page (LAND-010) are not part of the repository: they are hosted elsewhere
 * and named here. One build-time setting, PUBLIC_MEDIA_BASE, says where. Without it the page renders
 * no video section at all, never a player with nothing to play.
 */

/** The file names under the media base: the web encodes' names, which a re-encode keeps. */
export const MEDIA_FILES = {
  explainer1080: 'yomorai-explainer-1080p.mp4',
  explainer720: 'yomorai-explainer-720p.mp4',
  explainerPoster: 'yomorai-explainer-poster.webp',
  explainerCaptions: 'yomorai-explainer.en.vtt',
  demo1080: 'yomorai-demo-1080p.mp4',
  demo720: 'yomorai-demo-720p.mp4',
  demoLoopAv1: 'yomorai-demo-loop-1080p.webm',
  demoLoop1080: 'yomorai-demo-loop-1080p.mp4',
  demoLoop720: 'yomorai-demo-loop-720p.mp4',
  demoPoster: 'yomorai-demo-poster.webp',
  demoCaptions: 'yomorai-demo.en.vtt',
} as const;

/** The production media host (an R2 bucket on a custom domain); the deploy build sets PUBLIC_MEDIA_BASE to it. */
export const PRODUCTION_MEDIA_BASE = 'https://media.yomorai.com/';

export type MediaUrls = { [K in keyof typeof MEDIA_FILES]: string } & {
  /** The origin the media is served from, or null when it is the site's own (a path base). */
  origin: string | null;
};

/**
 * The URLs of every media file under `base`, or null when no base is set (unset or blank).
 * A base is an https URL (http only for localhost) or a path from the site root; anything else fails the build, so a typo
 * never ships a page of broken players.
 */
export function mediaUrls(base: string | undefined | null): MediaUrls | null {
  const raw = (base ?? '').trim();
  if (!raw) return null;
  // A query, a fragment, a backslash or white space would corrupt every file name appended to the base.
  if (/[?#\\\s]/.test(raw)) throw new Error(`PUBLIC_MEDIA_BASE must not contain a query, a fragment, a backslash or white space: ${JSON.stringify(raw)}`);
  let prefix: string;
  let origin: string | null = null;
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    prefix = raw;
  } else {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error(`PUBLIC_MEDIA_BASE must be an http(s) URL or a path from the site root, not ${JSON.stringify(raw)}`);
    }
    // Plain http only for a media host on this machine (a local preview or the tests); anywhere else, https.
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error(`PUBLIC_MEDIA_BASE must be an https URL (http only for localhost), not ${JSON.stringify(raw)}`);
    if (url.username || url.password) throw new Error('PUBLIC_MEDIA_BASE must not carry credentials');
    prefix = url.href;
    origin = url.origin;
  }
  if (!prefix.endsWith('/')) prefix += '/';
  const urls = Object.fromEntries(Object.entries(MEDIA_FILES).map(([k, name]) => [k, prefix + name])) as Record<keyof typeof MEDIA_FILES, string>;
  return { ...urls, origin };
}
