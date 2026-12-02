import type { BlobStore } from '@yomorai/core';
import { assertBlobContent, assertBlobKey } from '@yomorai/storage';

/** The part of the R2 bucket binding this store uses, declared structurally. */
export interface R2PutOptionsLike {
  onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string };
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  /** Hex SHA-256 of the body: R2 refuses the upload when the bytes do not match, and keeps it as `checksums.sha256`. */
  sha256?: string;
}

/** What `head` tells about an object (R2Object). */
export interface R2ObjectLike {
  size?: number;
  checksums?: { sha256?: ArrayBuffer };
}

export interface R2BucketLike {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  /** Resolves to null when `onlyIf` was not satisfied. */
  put(key: string, value: Uint8Array | ArrayBuffer, options?: R2PutOptionsLike): Promise<object | null>;
  head(key: string): Promise<R2ObjectLike | null>;
  /** R2 deletes up to 1000 keys in one call. */
  delete(keys: string | string[]): Promise<void>;
}

/** Keys per R2 delete call (the binding's limit). */
export const R2_DELETE_BATCH = 1000;

/**
 * Content-addressed evidence in R2 under `evidence/sha256/<hash>` (STORE-001).
 *
 * Write-once (STORE-003): an existing object is never written again (`head`),
 * and the write itself is a conditional create (`If-None-Match: *`), so two
 * concurrent writers cannot replace each other's object; a null result means
 * the object already existed. That the binding honours the conditional create
 * is covered by a live conformance check during deployment, not by unit tests.
 */
export class R2BlobStore implements BlobStore {
  private readonly bucket: R2BucketLike;
  private readonly prefix: string;

  constructor(bucket: R2BucketLike, prefix = 'evidence/sha256/') {
    this.bucket = bucket;
    this.prefix = prefix;
  }

  keyFor(sha256: string): string {
    assertBlobKey(sha256);
    return this.prefix + sha256;
  }

  async put(sha256: string, bytes: Uint8Array, contentType: string): Promise<{ created: boolean }> {
    await assertBlobContent(sha256, bytes);
    const key = this.keyFor(sha256);
    if ((await this.bucket.head(key)) !== null) return { created: false };
    const stored = await this.bucket.put(key, bytes, {
      onlyIf: { etagDoesNotMatch: '*' },
      httpMetadata: { contentType },
      customMetadata: { sha256 },
      // STORE-008: R2 checks the bytes against this hash and keeps it, so `head` can attest the content later.
      sha256,
    });
    return { created: stored !== null };
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    const object = await this.bucket.get(this.keyFor(sha256));
    return object === null ? null : new Uint8Array(await object.arrayBuffer());
  }

  async has(sha256: string): Promise<boolean> {
    return (await this.bucket.head(this.keyFor(sha256))) !== null;
  }

  /**
   * STORE-008: one metadata request, no body. `sha256` is the checksum R2 verified when the object was uploaded,
   * or null for an object stored before uploads carried one (only a read can tell for those).
   */
  async head(sha256: string): Promise<{ bytes: number; sha256: string | null } | null> {
    const object = await this.bucket.head(this.keyFor(sha256));
    if (object === null) return null;
    const checksum = object.checksums?.sha256;
    return { bytes: object.size ?? 0, sha256: checksum ? toHex(new Uint8Array(checksum)) : null };
  }

  async delete(sha256: string): Promise<void> {
    await this.bucket.delete(this.keyFor(sha256));
  }

  async deleteMany(sha256s: readonly string[]): Promise<void> {
    const keys = sha256s.map((h) => this.keyFor(h));
    for (let i = 0; i < keys.length; i += R2_DELETE_BATCH) await this.bucket.delete(keys.slice(i, i + R2_DELETE_BATCH));
  }
}

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
