import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../..', import.meta.url));

describe('repository hygiene', () => {
  it('[STORE-001] no local review data (SQLite, evidence) is tracked: it can hold local account names and page content', () => {
    const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n');
    expect(tracked.filter((f) => /(^|\/)\.yomorai\/data\//.test(f))).toEqual([]);
  });
});
