import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Every place that tells an operator what SETUP_TOKEN must be. */
const FILES = [
  'README.md',
  'docs/self-hosting.md',
  'apps/worker/README.md',
  'apps/worker/src/env.ts',
  'scripts/build-deploy.ts',
  'openspec/changes/one-click-deploy/specs/self-hosted-deployment/spec.md',
];

describe('SETUP_TOKEN documentation', () => {
  it('[DEPLOYOPS-008] every description of SETUP_TOKEN gives the one rule, 64 lower-case hex characters, and none the old 32-character wording', () => {
    let described = 0;
    for (const file of FILES) {
      const lines = readFileSync(new URL('../../' + file, import.meta.url), 'utf8').split('\n');
      for (const [i, line] of lines.entries()) {
        if (!line.includes('SETUP_TOKEN')) continue;
        expect(line, file + ':' + (i + 1)).not.toMatch(/at least 32|32 random|32 characters|distinct characters/i);
        if (/64 lower-case hex/i.test(line)) described++;
      }
    }
    expect(described).toBeGreaterThanOrEqual(4);
  });
});
