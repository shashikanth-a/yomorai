import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STALE = /at least 32|32 random|32 characters|distinct characters/i;

/** Every tracked text file, outside dependencies and build output: no hand-kept list to fall behind. */
function trackedTextFiles(): { file: string; text: string }[] {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
  const out: { file: string; text: string }[] = [];
  for (const file of files) {
    if (/(^|\/)(node_modules|dist)\//.test(file)) continue;
    let text: string;
    try {
      text = readFileSync(ROOT + file, 'utf8');
    } catch {
      continue; // deleted in the working tree, or not a file
    }
    if (text.includes('\0')) continue; // binary
    out.push({ file, text });
  }
  return out;
}

/** Each mention of SETUP_TOKEN with the line before it (a comment above a declaration) and its sentence after it, across at most one line break. */
const descriptions = (text: string): string[] => [...text.matchAll(/(?:[^\n]*\n)?[^.\n]*SETUP_TOKEN[^.\n]*(?:\n[^.\n]*)?/g)].map((m) => m[0]);

describe('SETUP_TOKEN documentation', () => {
  it('[DEPLOYOPS-008] every description of SETUP_TOKEN in the repository gives the one rule, 64 lower-case hex characters, and none the old 32-character wording', () => {
    const files = trackedTextFiles();
    expect(files.length).toBeGreaterThan(100);
    const stale: string[] = [];
    for (const { file, text } of files) {
      if (!text.includes('SETUP_TOKEN')) continue;
      for (const sentence of descriptions(text)) {
        if (STALE.test(sentence)) stale.push(file + ': ' + sentence.replace(/\s+/g, ' ').slice(0, 160));
      }
    }
    expect(stale).toEqual([]);
    // The operator-facing places all state the rule.
    for (const file of ['docs/self-hosting.md', 'apps/worker/README.md', 'apps/worker/src/env.ts', 'scripts/build-deploy.ts', 'apps/worker/src/setup.ts']) {
      const text = files.find((f) => f.file === file)?.text ?? '';
      expect(
        descriptions(text).some((sentence) => /64 lower-case hex/i.test(sentence)),
        file,
      ).toBe(true);
    }
  });
});
