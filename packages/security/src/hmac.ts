import { fromHex, timingSafeEqual, toHex, utf8, type Bytes } from './hash.ts';

export type SignatureResult = { ok: true } | { ok: false; reason: 'missing_signature' | 'malformed_signature' | 'signature_mismatch' | 'missing_secret' };

async function hmac(secret: string, rawBody: Uint8Array | string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', utf8(secret) as Bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const body = typeof rawBody === 'string' ? utf8(rawBody) : rawBody;
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, body as Bytes));
}

/** HMAC-SHA256 of `message` under `key`, as lowercase hex. */
export async function hmacSha256Hex(key: string, message: Uint8Array | string): Promise<string> {
  return toHex(await hmac(key, message));
}

/**
 * LIFE-009: verify a GitHub webhook delivery against X-Hub-Signature-256.
 * Must be called on the raw request body before it is parsed or acted on.
 */
export async function verifyWebhookSignature(secret: string, rawBody: Uint8Array | string, header: string | null | undefined): Promise<SignatureResult> {
  if (!secret) return { ok: false, reason: 'missing_secret' };
  if (!header) return { ok: false, reason: 'missing_signature' };
  const m = /^sha256=([0-9a-f]{64})$/i.exec(header.trim());
  if (!m) return { ok: false, reason: 'malformed_signature' };
  const expected = await hmac(secret, rawBody);
  return timingSafeEqual(expected, fromHex(m[1]!)) ? { ok: true } : { ok: false, reason: 'signature_mismatch' };
}

/** Sign a body the way GitHub does. Used by tests and by the GitHub Action forwarder. */
export async function signWebhookBody(secret: string, rawBody: Uint8Array | string): Promise<string> {
  return 'sha256=' + toHex(await hmac(secret, rawBody));
}
