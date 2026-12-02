import type { BlobStore, MetadataStore } from '@yomorai/core';
import type { CommentImageRef } from '@yomorai/schemas';
import { evidenceExpiredAt } from '@yomorai/storage';

/**
 * GH-008: the images in a pull-request comment, served by the deployment at capability URLs.
 *
 *   GET /api/comment-images/<evidence id>/<expiry, unix seconds>/<token>
 *
 * The token is HMAC-SHA256 over "yomorai-comment-image:v1:<id>:<expiry>" with a key derived from
 * SESSION_SECRET. It grants that one image until that time and nothing else: another id, another expiry or
 * another kind of evidence needs another token, which only the deployment can compute, so the evidence store
 * cannot be enumerated. Verification uses WebCrypto's `verify`, which compares in constant time. No cookie and
 * no session are involved: GitHub's image proxy (camo) fetches the URL anonymously.
 *
 * Every refusal (malformed, wrong token, expired, unknown, not a crop, removed by retention) is the same
 * 404, so a caller learns nothing about which part was wrong.
 */

export const COMMENT_IMAGE_PATH = '/api/comment-images/';
const LABEL = 'yomorai-comment-image-key:v1';
/** GH-008: how long a cache may keep an image: five minutes, so a removed image does not linger. */
export const MAX_CACHE_SECONDS = 300;

const enc = new TextEncoder();
const b64url = (bytes: ArrayBuffer): string =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const fromB64url = (s: string): Uint8Array<ArrayBuffer> | null => {
  if (!/^[A-Za-z0-9_-]{43}$/.test(s)) return null;
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '=');
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const message = (evidenceId: string, exp: number) => enc.encode('yomorai-comment-image:v1:' + evidenceId + ':' + exp);

/** The signing key, derived from the session secret so that no new secret is needed; null without one. */
export async function commentImageKey(sessionSecret: string | undefined): Promise<CryptoKey | null> {
  if (!sessionSecret || sessionSecret.length < 32) return null;
  const root = await crypto.subtle.importKey('raw', enc.encode(sessionSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', root, enc.encode(LABEL));
  return crypto.subtle.importKey('raw', derived, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/**
 * The capability URL of one stored crop under `baseUrl` (the deployment's public origin), or null.
 *
 * Seam (GH-007): `baseUrl` is whatever absolute URL the deployment publishes links under. Today that is
 * DASHBOARD_URL; when the dashboard URL defaults to the Worker's own origin, images follow without a change here.
 */
export async function commentImageUrl(baseUrl: string | null, key: CryptoKey | null, ref: CommentImageRef): Promise<string | null> {
  if (!baseUrl || !key || !/^[A-Za-z0-9_.:-]{1,64}$/.test(ref.evidenceId)) return null;
  const exp = Math.floor(Date.parse(ref.expiresAt) / 1000);
  if (!Number.isFinite(exp)) return null;
  let origin: string;
  try {
    const u = new URL(baseUrl);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1'))) return null;
    origin = u.origin;
  } catch {
    return null;
  }
  const mac = b64url(await crypto.subtle.sign('HMAC', key, message(ref.evidenceId, exp)));
  return origin + COMMENT_IMAGE_PATH + encodeURIComponent(ref.evidenceId) + '/' + exp + '/' + mac;
}

export interface CommentImageServeDeps {
  key: CryptoKey | null;
  store: Pick<MetadataStore, 'getEvidence'>;
  blobs: Pick<BlobStore, 'get'>;
  nowMs: number;
}

const notFound = () =>
  new Response('Not found', {
    status: 404,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  });

/** Answer `GET /api/comment-images/...`: the image, or 404. */
export async function serveCommentImage(request: Request, deps: CommentImageServeDeps): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return notFound();
  const path = new URL(request.url).pathname;
  const m = /^\/api\/comment-images\/([A-Za-z0-9_.:-]{1,64})\/(\d{1,12})\/([A-Za-z0-9_-]{43})$/.exec(path);
  if (!m || !deps.key) return notFound();
  const [, evidenceId, expText, macText] = m as unknown as [string, string, string, string];
  const exp = Number(expText);
  const mac = fromB64url(macText);
  if (!mac) return notFound();
  // Constant-time comparison (WebCrypto HMAC verify), before anything is read from storage.
  if (!(await crypto.subtle.verify('HMAC', deps.key, mac, message(evidenceId, exp)))) return notFound();
  if (exp * 1000 <= deps.nowMs) return notFound();
  const item = await deps.store.getEvidence(evidenceId);
  // Only crops made for comments are served, and only while the evidence itself is current.
  if (!item || item.kind !== 'image_crop' || item.contentType !== 'image/png' || evidenceExpiredAt(item)) return notFound();
  if (!item.expiresAt || Date.parse(item.expiresAt) <= deps.nowMs || Math.floor(Date.parse(item.expiresAt) / 1000) !== exp) return notFound();
  const bytes = await deps.blobs.get(item.sha256);
  if (!bytes) return notFound();
  const remaining = Math.max(0, Math.min(MAX_CACHE_SECONDS, exp - Math.floor(deps.nowMs / 1000)));
  return new Response(request.method === 'HEAD' ? null : (bytes as unknown as BodyInit), {
    status: 200,
    headers: {
      'content-type': 'image/png',
      'content-length': String(bytes.byteLength),
      // Short-lived in caches (GitHub's image proxy among them), never past the evidence's expiry, and not
      // `immutable`: an image removed by retention or by turning images off stops being served within minutes.
      'cache-control': `public, max-age=${remaining}`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'cross-origin',
    },
  });
}
