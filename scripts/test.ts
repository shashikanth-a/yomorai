/**
 * Runs the test suites with `bun test`.
 *
 *   pnpm test                         every suite but e2e
 *   pnpm test unit contract           some suites
 *   pnpm test e2e --shard=2/3         one CI slice of a suite (balanced by recorded file durations)
 *   pnpm test --files a.test.ts ...   given files (for example only the tests a change can reach)
 *   pnpm test e2e --workers 2         worker processes (default: by suite)
 *   pnpm test --affected origin/main  only the tests the changes since that commit can reach
 *   pnpm test --junit out.xml         also write a JUnit report
 *   pnpm test:timings                 every suite, recording file durations for CI shards
 *
 * A suite is a set of files with its own worker count and setup; `bun test`
 * has no named projects. Before the files run, every sample-application
 * variant is built once (verification/e2e/variant-cache.ts), and the run gets
 * a browser scope (verification/browser-scope.ts): browsers it leaves running
 * are killed and fail the run. Test titles carry requirement IDs, e.g. "[LIFE-004]".
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeLeaks, openScope } from '../verification/browser-scope.ts';
import { NON_E2E, SUITES, TIMEOUT, filesOf, suiteOf } from './suites.ts';
import { prebuildVariants } from '../verification/e2e/variant-cache.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

const bunBin = join(root, 'node_modules', '.bin', 'bun');

/** Runs one group of files that share a timeout. Resolves with the exit code. */
function runBun(files: string[], o: { timeout: number; workers: number; junit?: string; updateTimings: boolean; extra?: string[] }): Promise<number> {
  const args = ['test', `--timeout=${o.timeout}`, '--preload=./verification/bun-preload.ts', '--timings=verification/test-timings.json'];
  if (o.workers > 1) args.push(`--parallel=${o.workers}`);
  // Only on request (pnpm test:timings): runs in parallel would overwrite each other's durations.
  if (o.updateTimings) args.push('--update-timings');
  if (o.junit) args.push('--reporter=junit', `--reporter-outfile=${o.junit}`);
  args.push(...(o.extra ?? []), ...files.map((f) => './' + f));
  return new Promise((done) => {
    const child = spawn(bunBin, args, { cwd: root, stdio: 'inherit' });
    child.on('error', (e) => {
      process.stderr.write(`could not start bun: ${e.message}\n`);
      done(1);
    });
    child.on('close', (code) => done(code ?? 1));
  });
}

const xml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * `bun test` leaves a file that throws while loading out of its JUnit report altogether, so the release report
 * could not tell it from a file that never ran. Each such file is added as failed: one failed case per test
 * title it declares (so its requirement ids show as failing), or one case for the file.
 */
export function recordUnloaded(report: string, files: string[]): string[] {
  if (!existsSync(report)) return [];
  const text = readFileSync(report, 'utf8');
  const present = new Set([...text.matchAll(/<testsuite\b[^>]*\bfile="([^"]*)"/g)].map((m) => m[1]!.replace(/^\.\//, '')));
  const missing = files.filter((f) => !present.has(f));
  if (!missing.length) return [];
  const suites = missing.map((file) => {
    const titles = [...readFileSync(join(root, file), 'utf8').matchAll(/\b(?:it|test)(?:\.\w+)*\(\s*(['"`])(.*?)\1/g)].map((m) => m[2]!);
    const cases = (titles.length ? titles : ['(file did not load)']).map(
      (t) => `    <testcase name="${xml(t)}" classname="${xml(file)}" file="${xml(file)}"><failure message="the test file did not load" /></testcase>`,
    );
    return `  <testsuite name="${xml(file)}" file="${xml(file)}" tests="${cases.length}" failures="${cases.length}">\n${cases.join('\n')}\n  </testsuite>`;
  });
  writeFileSync(report, text.replace(/<\/testsuites>\s*$/, suites.join('\n') + '\n</testsuites>\n'));
  return missing;
}

/**
 * The files of shard `index` (1-based) of `count`: every file goes to the shard with the least recorded time so
 * far, slowest first, so the shards finish together. Computed here rather than by `bun test --shard`, so the run
 * knows which files it was given, and a file that fails to load is recorded as failed (recordUnloaded).
 */
export function shardFiles(files: string[], index: number, count: number, durations: Record<string, number>): string[] {
  const known = files
    .map((f) => durations[f])
    .filter((d): d is number => typeof d === 'number')
    .sort((a, b) => a - b);
  const median = known.length ? known[Math.floor(known.length / 2)]! : 1;
  const ms = (f: string) => durations[f] ?? median;
  const shards = Array.from({ length: count }, () => ({ total: 0, files: [] as string[] }));
  for (const f of [...files].sort((a, b) => ms(b) - ms(a) || (a < b ? -1 : 1))) {
    const least = shards.reduce((m, sh) => (sh.total < m.total ? sh : m));
    least.files.push(f);
    least.total += ms(f);
  }
  return shards[index - 1]!.files.sort();
}

function recordedDurations(): Record<string, number> {
  try {
    return (JSON.parse(readFileSync(join(root, 'verification', 'test-timings.json'), 'utf8')) as { files: Record<string, number> }).files;
  } catch {
    return {};
  }
}

async function main(argv: string[]): Promise<number> {
  const value = (flag: string): string | undefined => {
    const i = argv.findIndex((a) => a === flag || a.startsWith(flag + '='));
    if (i < 0) return undefined;
    const a = argv[i]!;
    return a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[i + 1];
  };
  const filesFlag = argv.indexOf('--files');
  // --files takes the arguments after it up to the next flag.
  const listed = filesFlag >= 0 ? argv.slice(filesFlag + 1, ((i) => (i < 0 ? undefined : filesFlag + 1 + i))(argv.slice(filesFlag + 1).findIndex((a) => a.startsWith('--')))) : null;
  let given = listed;
  // --affected <base>: only the test files the changes since <base> can reach (scripts/affected.ts).
  const base = value('--affected');
  if (base) {
    const { affected, changedSince } = await import('./affected.ts');
    const a = affected(changedSince(base));
    process.stdout.write(`affected since ${base}: ${a.all ? 'everything (' + a.reason + ')' : a.tests.length + ' test file(s) (' + a.reason + ')'}\n`);
    given = a.tests;
  }
  const names = argv.filter((a) => !listed?.includes(a)).filter((a, i, all) => !a.startsWith('--') && !['--workers', '--junit', '--shard', '--affected'].includes(all[i - 1] ?? ''));
  const unknown = names.filter((n) => !SUITES.some((s) => s.name === n));
  if (unknown.length) {
    process.stderr.write(`unknown suite(s): ${unknown.join(', ')}; suites: ${SUITES.map((s) => s.name).join(', ')}\n`);
    return 2;
  }
  // Named suites; otherwise files listed with --files run in whichever suite they belong to, and everything
  // else (including --affected) runs every suite but e2e, which runs only when named.
  const chosen = names.length ? SUITES.filter((s) => names.includes(s.name)) : listed ? SUITES : SUITES.filter((s) => NON_E2E.includes(s.name));
  const cores = availableParallelism();
  const workersFlag = value('--workers');
  const junit = value('--junit');
  const shard = value('--shard');

  // e2e runs in a bun process of its own; every other suite shares one (one coordinator, all workers busy).
  const groups = new Map<'rest' | 'e2e', { files: string[]; workers: number; variants: boolean; extra: string[] }>();
  for (const suite of chosen) {
    const files = given ? given.filter((f) => suiteOf(f)?.name === suite.name) : filesOf(suite);
    if (!files.length) continue;
    const key = suite.name === 'e2e' ? 'e2e' : 'rest';
    const g = groups.get(key) ?? { files: [], workers: 0, variants: false, extra: [] };
    g.files.push(...files);
    g.workers = Math.max(g.workers, workersFlag ? Number(workersFlag) : suite.workers(cores));
    g.variants ||= suite.variants;
    for (const e of suite.extra ?? []) if (!g.extra.includes(e)) g.extra.push(e);
    groups.set(key, g);
  }
  if (given) {
    const orphans = given.filter((f) => !suiteOf(f));
    if (orphans.length) process.stderr.write(`not in any suite, skipped: ${orphans.join(', ')}\n`);
  }
  if (!groups.size) {
    process.stdout.write('no test files to run\n');
    return 0;
  }

  const scope = openScope('bun-test');
  let code = 0;
  try {
    if ([...groups.values()].some((g) => g.variants)) await prebuildVariants({ log: (line) => process.stderr.write(line + '\n') });
    const [shardIndex, shardCount] = shard ? shard.split('/').map(Number) : [1, 1];
    if (!Number.isInteger(shardIndex) || !Number.isInteger(shardCount) || shardIndex! < 1 || shardIndex! > shardCount!) throw new Error(`--shard takes i/n with 1 <= i <= n, not ${shard}`);
    const durations = recordedDurations();
    for (const [key, g] of groups) {
      // One report per bun process: <name>.xml, or <name>-rest.xml and <name>-e2e.xml when both run.
      // Resolved against the caller's directory (bun runs from the repository root), and its folder created: bun
      // does not create it, and a fresh checkout has no verification/reports.
      const named = junit && groups.size > 1 ? junit.replace(/\.xml$/, `-${key}.xml`) : junit;
      const out = named ? resolve(named) : undefined;
      if (out) mkdirSync(dirname(out), { recursive: true });
      const files = shardCount === 1 ? g.files : shardFiles(g.files, shardIndex!, shardCount!, durations);
      if (!files.length) continue;
      const rc = await runBun(files, {
        timeout: TIMEOUT[key],
        workers: g.workers,
        extra: g.extra,
        updateTimings: argv.includes('--update-timings'),
        ...(out ? { junit: out } : {}),
      });
      if (out && !existsSync(out)) {
        // A missing report would leave the release gate without these results; never pass silently.
        process.stderr.write(`no JUnit report was written to ${out}\n`);
        code ||= 1;
      } else if (out) {
        const unloaded = recordUnloaded(out, files);
        if (unloaded.length) {
          process.stderr.write(`did not load (recorded as failed in ${out}): ${unloaded.join(', ')}\n`);
          code ||= 1;
        }
      }
      if (rc !== 0) code = rc;
    }
  } finally {
    const leaks = scope.close();
    if (leaks.length) {
      process.stderr.write(describeLeaks(leaks) + '\n');
      code ||= 1;
    }
  }
  return code;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main(process.argv.slice(2));
