import { randomUUID } from 'node:crypto';
import { link, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BlobStore } from '@yomorai/core';
import { assertBlobContent, assertBlobKey } from '@yomorai/storage';

const isCode = (error: unknown, code: string): boolean => typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;

/**
 * Content-addressed evidence on the local filesystem (STORE-001):
 * `<dir>/sha256/<first two hex digits>/<hash>`.
 *
 * Write-once (STORE-003): the bytes go to a private file created exclusively
 * (`wx`) and are then hard-linked to the final name. Linking fails if the name
 * exists, so an object can never be replaced, and a reader never sees a
 * partly written object.
 */
export class FileBlobStore implements BlobStore {
  private readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  /** Where an object lives. The key is validated first, so it cannot escape the directory. */
  pathFor(sha256: string): string {
    assertBlobKey(sha256);
    return join(this.dir, 'sha256', sha256.slice(0, 2), sha256);
  }

  async put(sha256: string, bytes: Uint8Array, _contentType: string): Promise<{ created: boolean }> {
    await assertBlobContent(sha256, bytes);
    const path = this.pathFor(sha256);
    if (await this.has(sha256)) return { created: false };
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o444 });
      await link(temporary, path);
      return { created: true };
    } catch (error) {
      if (isCode(error, 'EEXIST')) return { created: false };
      throw error;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async get(sha256: string): Promise<Uint8Array | null> {
    try {
      const data = await readFile(this.pathFor(sha256));
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    } catch (error) {
      if (isCode(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async has(sha256: string): Promise<boolean> {
    try {
      return (await stat(this.pathFor(sha256))).isFile();
    } catch (error) {
      if (isCode(error, 'ENOENT')) return false;
      throw error;
    }
  }

  /** A file system keeps no hash of a file's bytes, so presence is all `head` can tell; status reads verify (STORE-008). */
  async head(sha256: string): Promise<{ bytes: number; sha256: null } | null> {
    try {
      const info = await stat(this.pathFor(sha256));
      return info.isFile() ? { bytes: info.size, sha256: null } : null;
    } catch (error) {
      if (isCode(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async delete(sha256: string): Promise<void> {
    await rm(this.pathFor(sha256), { force: true });
  }

  async deleteMany(sha256s: readonly string[]): Promise<void> {
    for (const sha256 of sha256s) await this.delete(sha256);
  }
}
