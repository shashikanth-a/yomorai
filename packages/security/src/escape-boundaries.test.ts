import { describe, expect, it } from 'vitest';
import { decryptBlob, encryptBlob, generateKeyHex, profileAad } from './crypto.ts';
import { codeBlock, codeSpan, escapeMarkdown } from './escape.ts';

const ZW = '​';

/**
 * Exact behaviour at the edges of the GH-003 escaping and the AUTH-004 encryption: lengths at and around each
 * limit, the inputs each rule exists for, and the inputs it must leave alone.
 */
describe('escaping untrusted text at its limits', () => {
  it('[GH-003] Markdown text is cut only when it is longer than the limit, to exactly the limit', () => {
    expect(escapeMarkdown('abcde', 5)).toBe('abcde');
    expect(escapeMarkdown('abcdef', 5)).toBe('abcd…');
    expect(escapeMarkdown('abcd', 5)).toBe('abcd');
  });

  it('[GH-003] http and https links, and www hosts, do not auto-link', () => {
    expect(escapeMarkdown('see http://evil.example')).toBe(`see http:${ZW}//evil.example`);
    expect(escapeMarkdown('see https://evil.example')).toBe(`see https:${ZW}//evil.example`);
    expect(escapeMarkdown('www.evil.example')).toBe(`www${ZW}.evil.example`);
  });

  it('[GH-003] an issue reference (# then a digit) cannot link; a # before anything else is only escaped', () => {
    expect(escapeMarkdown('fixes #12')).toBe(`fixes \\#${ZW}12`);
    expect(escapeMarkdown('# heading')).toBe('\\# heading');
    expect(escapeMarkdown('#x')).toBe('\\#x');
  });

  it('[GH-003] a code span is cut only beyond its limit, to exactly the limit', () => {
    expect(codeSpan('abcde', 5)).toBe('`abcde`');
    expect(codeSpan('abcdef', 5)).toBe('`abcd…`');
  });

  it('[GH-003] a code span is padded exactly when its text starts or ends with a backtick, or is empty', () => {
    expect(codeSpan('plain')).toBe('`plain`');
    expect(codeSpan('`start')).toBe('`` `start ``');
    expect(codeSpan('end`')).toBe('`` end` ``');
    expect(codeSpan('mid`dle')).toBe('``mid`dle``');
    expect(codeSpan('')).toBe('`  `');
  });

  it('[GH-003] a code block is cut only beyond its limit, and its fence is longer than any run inside', () => {
    expect(codeBlock('abcde', '', 5)).toBe('```\nabcde\n```');
    expect(codeBlock('abcdef', '', 5)).toBe('```\nabcd…\n```');
    expect(codeBlock('a ```` b', 'ts')).toBe('`````ts\na ```` b\n`````');
  });
});

describe('profile encryption at its limits', () => {
  it('[AUTH-004] a key that is not 32 bytes is refused, even one AES would accept (16 bytes)', async () => {
    await expect(encryptBlob('00'.repeat(16), 'k1', 'aad', 'secret')).rejects.toThrow('profile encryption key must be 32 bytes');
    await expect(encryptBlob('00'.repeat(33), 'k1', 'aad', 'secret')).rejects.toThrow('profile encryption key must be 32 bytes');
  });

  it('[AUTH-004] a blob of another format version is refused, not decrypted', async () => {
    const key = generateKeyHex();
    const aad = profileAad('acme/shop', 'preview', 'tester');
    const blob = await encryptBlob(key, 'k1', aad, 'secret');
    expect(await decryptBlob(key, aad, blob)).toBe('secret');
    await expect(decryptBlob(key, aad, { ...blob, v: 2 as unknown as 1 })).rejects.toThrow('unsupported blob version');
  });
});
