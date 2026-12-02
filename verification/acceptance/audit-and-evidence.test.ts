/**
 * Acceptance for two critical guarantees of the audit-hardening and api-storage-efficiency changes, from the
 * operator's side:
 *   AUDIT-004: deliveries that do not carry this deployment's webhook signature never reach the audit log.
 *   STORE-008: listing evidence asks R2 for each object's attested SHA-256 instead of downloading it, and an
 *   object whose bytes were replaced is still reported as failing its integrity check.
 */
import { describe, expect, it } from 'vitest';
import { ManualClock } from '@yomorai/core';
import { sha256Hex, signWebhookBody } from '@yomorai/security';
import { blobStatus, putVerified, SqlMetadataStore } from '@yomorai/storage';
import { createLogger, memorySink } from '@yomorai/telemetry';
import { R2BlobStore, type R2BucketLike, type R2ObjectLike, type R2PutOptionsLike } from '../../packages/adapters-cloudflare/src/storage/r2.ts';
import { nodeSqliteDriver } from '../../packages/adapters-node/src/storage/sqlite.ts';
import { RejectionCounter, handleWebhook, type WebhookContext } from '../../apps/worker/src/webhook.ts';

const SECRET = 'acceptance-webhook-secret';
const bytesOf = (s: string) => new TextEncoder().encode(s);
const hexToBuffer = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16))).buffer;

/** A bucket that behaves like R2 for what this test needs: it checks and keeps an upload's SHA-256. */
class R2Like implements R2BucketLike {
  readonly objects = new Map<string, { bytes: Uint8Array; sha256: string | null }>();
  readonly calls = { get: 0, head: 0 };
  async get(key: string) {
    this.calls.get++;
    const o = this.objects.get(key);
    return o ? { arrayBuffer: async () => o.bytes.slice().buffer } : null;
  }
  async put(key: string, value: Uint8Array | ArrayBuffer, options?: R2PutOptionsLike) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    if (options?.onlyIf?.etagDoesNotMatch === '*' && this.objects.has(key)) return null;
    if (options?.sha256 && (await sha256Hex(bytes)) !== options.sha256) throw new Error('the SHA-256 did not match');
    this.objects.set(key, { bytes, sha256: options?.sha256 ?? null });
    return {};
  }
  async head(key: string): Promise<R2ObjectLike | null> {
    this.calls.head++;
    const o = this.objects.get(key);
    return o ? { size: o.bytes.byteLength, ...(o.sha256 ? { checksums: { sha256: hexToBuffer(o.sha256) } } : {}) } : null;
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
}

describe('audit log and evidence status, as an operator sees them', () => {
  it('[AUDIT-004] a flood of deliveries with a wrong or missing signature is refused and leaves the audit log untouched', async () => {
    const clock = new ManualClock();
    const store = new SqlMetadataStore(nodeSqliteDriver(':memory:'), { clock });
    await store.migrate();
    const { sink, events } = memorySink();
    const ctx = {
      secret: SECRET,
      store,
      clock,
      logger: createLogger({ sink }),
      dashboardUrl: null,
      rejections: new RejectionCounter(),
      githubFor: () => {
        throw new Error('an unsigned delivery must not reach GitHub');
      },
      agent: () => {
        throw new Error('an unsigned delivery must not reach a repository');
      },
    } as unknown as WebhookContext;
    const body = bytesOf(JSON.stringify({ action: 'opened', repository: { full_name: 'acme/shop' } }));
    const wrong = await signWebhookBody('not-the-secret', body);
    for (let i = 0; i < 120; i++) {
      const headers = new Headers({ 'x-github-event': 'pull_request', 'x-github-delivery': 'forged-' + i, ...(i % 2 === 0 ? { 'x-hub-signature-256': wrong } : {}) });
      const res = await handleWebhook(ctx, body, headers);
      expect(res.status).toBe(401);
    }
    expect(await store.listAudit({ limit: 500 })).toEqual([]);
    // Logged, and bounded: not one line per delivery.
    const lines = events.filter((e) => e.event === 'webhook_rejected');
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(120);
  });

  it('[STORE-008] listing evidence uses R2’s attested checksum, never downloading it; replaced bytes still fail', async () => {
    const bucket = new R2Like();
    const blobs = new R2BlobStore(bucket);
    const shots = await Promise.all(['desktop', 'mobile', 'hero crop'].map((name) => putVerified(blobs, bytesOf('screenshot ' + name), 'image/png')));
    bucket.calls.get = 0;
    bucket.calls.head = 0;
    for (const s of shots) expect(await blobStatus(blobs, s.sha256)).toBe('verified');
    expect(bucket.calls).toEqual({ get: 0, head: 3 });

    // Someone with bucket access replaces an object's bytes; the attested checksum no longer matches its key.
    const victim = shots[0]!;
    const tampered = bytesOf('not the screenshot');
    bucket.objects.set(blobs.keyFor(victim.sha256), { bytes: tampered, sha256: await sha256Hex(tampered) });
    expect(await blobStatus(blobs, victim.sha256)).toBe('integrity_failed');
    // An absent object is reported missing.
    expect(await blobStatus(blobs, await sha256Hex('never stored'))).toBe('missing');
  });
});
