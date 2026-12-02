/**
 * Everything the release gate needs, on one machine, in one command.
 *
 *   pnpm verify                      every stage, then the release report and gate
 *   pnpm verify --slots 8            how much may run at once (default: the core count)
 *   pnpm verify --only e2e,tlc       only these stages (and what they need), then the report
 *   pnpm verify --skip mutations     every stage but these
 *   pnpm verify --list               print the stages and exit
 *
 * The stages are independent, so they run at the same time, within a budget
 * of slots (one slot is about one busy core). Each stage takes the slots it is
 * given and sizes its own parallelism to them (worker counts, TLC processes,
 * concurrent mutants), so stages do not starve each other. The longest stages
 * start first. The landing page's timing measurements (frame rate, Lighthouse)
 * run last, alone, when nothing else is running.
 *
 * Each stage writes its full output to verification/reports/logs/<stage>.log;
 * the console gets one line when a stage starts or ends, a line a minute about
 * what is still running, and the end of the log of a stage that failed. The
 * reports are the ones CI writes (junit*.xml, tlc.json, mutations.json); old
 * ones are removed first, so the release report reads only this run's evidence.
 * It ends with the release report, the release gate and a table of how long
 * every stage took. The exit code is non-zero when any stage or the gate failed.
 */
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browsersIn, describeLeaks, kill, openScope, type Scope } from '../verification/browser-scope.ts';
import { cacheRoot, prebuildVariants } from '../verification/e2e/variant-cache.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const reports = join(root, 'verification', 'reports');
const logs = join(reports, 'logs');
const bin = (name: string) => join(root, 'node_modules', '.bin', name);

export interface Stage {
  name: string;
  /** What the stage checks, for --list. */
  what: string;
  /** Slots the stage occupies while it runs. */
  slots: number;
  /** Commands run one after another; the stage fails at the first that fails. Or a function run in this process. */
  run: string[][] | ((log: (line: string) => void) => Promise<void>);
  /** Environment for the commands, given the stage's slots. */
  env?: (slots: number) => Record<string, string>;
  /** Stages that must have finished (successfully) first. */
  after?: string[];
  /** Runs only when nothing else runs, after every other stage it does not precede. */
  alone?: boolean;
  /** Typical duration in seconds on a 10-core machine; longer stages start first. */
  typical: number;
}

const tsx = bin('tsx');
const NON_E2E = ['unit', 'acceptance', 'contract', 'property', 'integration', 'security'];

export function stages(slots: number): Stage[] {
  const share = (n: number) => Math.max(1, Math.min(slots, n));
  return [
    {
      name: 'variants',
      what: 'build every sample-application variant once, into the content-addressed cache',
      // Usually a cache hit; a cold build takes a few cores for seconds, not worth holding slots back from the rest.
      slots: 1,
      run: async (log) => void (await prebuildVariants({ concurrency: share(4), log })),
      // Short, but the longest stages wait for it: it starts first.
      typical: 1000,
    },
    {
      name: 'typecheck',
      what: 'tsgo over the repository, then every package (turbo)',
      slots: share(2),
      run: [
        [bin('tsc'), '--noEmit', '-p', 'tsconfig.json'],
        [bin('turbo'), 'run', 'typecheck', '--concurrency=2', '--output-logs=errors-only'],
      ],
      typical: 60,
    },
    { name: 'lint', what: 'oxlint', slots: 1, run: [[bin('oxlint'), '.']], typical: 1 },
    { name: 'boundaries', what: 'package import boundaries', slots: 1, run: [[process.execPath, 'scripts/check-boundaries.mjs']], typical: 2 },
    // The same strict validation CI runs (ci.yml); without it a spec change could pass here and fail there.
    {
      name: 'openspec',
      what: 'OpenSpec changes, strictly',
      slots: 1,
      run: [['npx', '--yes', '@fission-ai/openspec@2', 'validate', '--all', '--strict']],
      env: () => ({ OPENSPEC_TELEMETRY: '0' }),
      typical: 6,
    },
    {
      name: 'traceability',
      what: 'requirement registry, test tags and the mutation catalogue',
      slots: 1,
      run: [
        [tsx, 'verification/traceability/check.ts'],
        [tsx, 'verification/mutations/run.ts', '--check'],
      ],
      typical: 3,
    },
    {
      name: 'tests',
      what: 'bun test: unit, acceptance, contract, property, integration, security',
      slots: share(4),
      after: ['variants', 'e2e'],
      run: [[tsx, 'scripts/test.ts', ...NON_E2E, '--workers', String(share(4)), '--junit', 'verification/reports/junit-tests.xml']],
      typical: 100,
    },
    {
      name: 'e2e',
      what: 'bun test: browser end-to-end tests against the sample application',
      // Runs first and alone (but for the static checks): four files at once, the golden file four reviews at
      // once, each with several browsers. Beside any other browser stage, even the light suites, screenshots
      // timed out (8 s) and the review gate rightly turned an intended change without its evidence into
      // "inconclusive"; alone it passes. It costs nothing overall: TLC, which follows, decides when a run ends.
      slots: share(8),
      after: ['variants'],
      run: [[tsx, 'scripts/test.ts', 'e2e', '--workers', String(share(4)), '--junit', 'verification/reports/junit-e2e.xml']],
      typical: 200,
    },
    {
      name: 'playwright-web',
      what: 'Playwright: the dashboard against real backends',
      slots: share(3),
      // Its backends run real reviews with browsers; beside the e2e stage both starve each other's screenshots.
      after: ['variants', 'e2e'],
      env: (n) => ({ YOMORAI_WEB_WORKERS: String(n) }),
      run: [[tsx, 'scripts/playwright.ts', 'web']],
      typical: 90,
    },
    {
      name: 'playwright-landing',
      what: 'Playwright: the landing page (everything but timing)',
      slots: share(2),
      after: ['e2e'],
      env: (n) => ({ YOMORAI_LANDING_WORKERS: String(n) }),
      run: [[tsx, 'scripts/playwright.ts', 'landing', '--phase', 'site']],
      typical: 30,
    },
    {
      name: 'playwright-sample',
      what: 'Playwright: the sample application',
      slots: share(2),
      after: ['e2e'],
      run: [[tsx, 'scripts/playwright.ts', 'sample-app']],
      typical: 15,
    },
    {
      name: 'tlc',
      what: 'TLC: every model and planted bug',
      // TLC runs after the browser-heavy test stages and holds the cores it really uses. Beside them, even at the
      // lowest priority, its threads starved the timed tests and hooks (a whole run took 14m43s, TLC alone 13m53s).
      // About a minute: execution's MC.cfg (about 30 s) is the longest configuration (docs/verification.md).
      slots: share(6),
      after: ['tests', 'e2e'],
      env: (n) => ({ TLC_JOBS: '3', TLC_WORKERS: String(n) }),
      run: [['bash', 'formal/run-tlc.sh']],
      typical: 60,
    },
    {
      name: 'mutations',
      what: 'the named critical mutations, each in its own copy',
      slots: share(3),
      after: ['variants', 'e2e'],
      run: [[tsx, 'verification/mutations/run.ts', '--concurrency', String(share(3))]],
      typical: 110,
    },
    {
      name: 'landing-timing',
      what: 'Playwright: the landing page timing measurements (frame rate, scroll, Lighthouse), alone',
      slots: slots,
      after: ['playwright-landing'],
      alone: true,
      run: [[tsx, 'scripts/playwright.ts', 'landing', '--phase', 'timing', '--no-build']],
      typical: 50,
    },
  ];
}

/* ---------------------------------------------------------------- options */

const argv = process.argv.slice(2);
const value = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const list = (name: string): string[] =>
  (value(name) ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

const slots = Math.max(1, Number(value('--slots') ?? availableParallelism()) || availableParallelism());
const all = stages(slots);

function selection(): Stage[] {
  const only = list('--only');
  const skip = list('--skip');
  const unknown = [...only, ...skip].filter((n) => !all.some((s) => s.name === n));
  if (unknown.length) throw new Error(`unknown stage(s): ${unknown.join(', ')}; known: ${all.map((s) => s.name).join(', ')}`);
  const wanted = new Set(only.length ? only : all.map((s) => s.name));
  for (const n of skip) wanted.delete(n);
  // What a wanted stage needs comes along.
  for (let grew = true; grew;) {
    grew = false;
    for (const s of all) {
      if (!wanted.has(s.name)) continue;
      for (const a of s.after ?? []) {
        if (wanted.has(a)) continue;
        wanted.add(a);
        grew = true;
      }
    }
  }
  return all.filter((s) => wanted.has(s.name));
}

/* ------------------------------------------------------------------- run */

interface Outcome {
  stage: Stage;
  status: 'passed' | 'failed' | 'not run';
  startedAt: number;
  ms: number;
  detail: string;
}

const t0 = Date.now();
const clock = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};
const say = (line: string) => process.stdout.write(`[${clock(Date.now() - t0).padStart(6)}] ${line}\n`);

function tail(path: string, lines: number): string {
  try {
    return readFileSync(path, 'utf8')
      .trimEnd()
      .split('\n')
      .slice(-lines)
      .map((l) => '    ' + l)
      .join('\n');
  } catch {
    return '';
  }
}

/** Process groups of the stage commands still running. */
const children = new Set<number>();
let scope: Scope | null = null;

/** Ctrl-C or a supervisor's SIGTERM: stop every stage and every browser they started, then exit. */
function interrupted(signal: NodeJS.Signals): void {
  for (const pid of children) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  setTimeout(() => {
    for (const pid of children) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    if (scope) kill(browsersIn(scope.dir));
    scope?.close();
    process.exit(signal === 'SIGINT' ? 130 : 143);
  }, 3_000);
}

function runCommand(cmd: string[], env: NodeJS.ProcessEnv, out: NodeJS.WritableStream): Promise<number> {
  return new Promise((resolve) => {
    out.write(`$ ${cmd.join(' ')}\n`);
    // Its own process group, so an interrupted run can stop the whole stage.
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    children.add(child.pid!);
    child.on('exit', () => children.delete(child.pid!));
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    child.on('error', (e) => (out.write(`could not start: ${e.message}\n`), resolve(127)));
    child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

async function runStage(stage: Stage): Promise<Outcome> {
  const startedAt = Date.now();
  const logPath = join(logs, stage.name + '.log');
  const out = createWriteStream(logPath);
  const done = (status: Outcome['status'], detail = ''): Outcome => ({ stage, status, startedAt, ms: Date.now() - startedAt, detail });
  try {
    if (typeof stage.run === 'function') {
      await stage.run((line) => out.write(line + '\n'));
      return done('passed');
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      FORCE_COLOR: '0',
      // Every stage reads the same prebuilt variants.
      YOMORAI_VARIANT_CACHE_DIR: cacheRoot(),
      ...(stage.env?.(stage.slots) ?? {}),
    };
    delete env.YOMORAI_VARIANT_CACHE;
    for (const cmd of stage.run) {
      const code = await runCommand(cmd, env, out);
      if (code !== 0)
        return done(
          'failed',
          `${cmd
            .slice(0, 3)
            .map((c) => c.replace(root, ''))
            .join(' ')} exited with ${code}`,
        );
    }
    return done('passed');
  } catch (error) {
    out.write(String(error instanceof Error ? (error.stack ?? error.message) : error) + '\n');
    return done('failed', error instanceof Error ? error.message : String(error));
  } finally {
    await new Promise<void>((r) => out.end(r));
  }
}

async function main(): Promise<number> {
  let selected: Stage[];
  try {
    selected = selection();
  } catch (error) {
    process.stderr.write((error as Error).message + '\n');
    return 2;
  }
  if (argv.includes('--list')) {
    for (const s of all) process.stdout.write(`${s.name.padEnd(20)} ${String(s.slots).padStart(2)} slot(s)${s.after ? `, after ${s.after.join(', ')}` : ''}${s.alone ? ', alone' : ''}  ${s.what}\n`);
    return 0;
  }

  // Only this run's evidence reaches the report.
  mkdirSync(logs, { recursive: true });
  for (const f of readdirSync(reports)) {
    if (/^junit.*\.xml$/.test(f) || ['tlc.json', 'mutations.json', 'verification.json', 'verification.md'].includes(f)) rmSync(join(reports, f), { force: true });
  }
  for (const f of readdirSync(logs)) rmSync(join(logs, f), { force: true });

  // Every browser a stage starts carries this run's temporary directory; any left at the end is a failure.
  scope = openScope('verify');
  process.once('SIGINT', interrupted);
  process.once('SIGTERM', interrupted);
  say(`verify: ${selected.map((s) => s.name).join(', ')}; ${slots} slots; logs in verification/reports/logs/`);
  const outcomes = new Map<string, Outcome>();
  const running = new Map<string, { stage: Stage; startedAt: number }>();
  const waiting = [...selected].sort((a, b) => b.typical - a.typical);
  let used = 0;

  // The variants first, on their own: a few seconds (none when cached), and the longest stages need them.
  const first = waiting.findIndex((s) => s.name === 'variants');
  if (first >= 0) {
    const [variants] = waiting.splice(first, 1);
    say('start variants');
    const o = await runStage(variants!);
    outcomes.set('variants', o);
    say(o.status === 'passed' ? `pass  variants in ${clock(o.ms)}` : `FAIL  variants: ${o.detail}\n${tail(join(logs, 'variants.log'), 30)}`);
  }

  const heartbeat = setInterval(() => {
    if (running.size) say(`running: ${[...running.values()].map((r) => `${r.stage.name} ${clock(Date.now() - r.startedAt)}`).join(', ')}`);
  }, 60_000);

  await new Promise<void>((resolve) => {
    const pump = (): void => {
      for (let i = 0; i < waiting.length;) {
        const stage = waiting[i]!;
        const needs = stage.after ?? [];
        const blocked = needs.find((n) => outcomes.has(n) && outcomes.get(n)!.status !== 'passed');
        if (blocked) {
          waiting.splice(i, 1);
          outcomes.set(stage.name, { stage, status: 'not run', startedAt: Date.now(), ms: 0, detail: `${blocked} did not pass` });
          say(`skip  ${stage.name}: ${blocked} did not pass`);
          continue;
        }
        const ready = needs.every((n) => outcomes.get(n)?.status === 'passed' || !selected.some((s) => s.name === n));
        const othersLeft = waiting.some((s) => s !== stage && !s.alone);
        const fits = stage.alone ? running.size === 0 && !othersLeft : used + stage.slots <= slots || running.size === 0;
        const aloneRunning = [...running.values()].some((r) => r.stage.alone);
        if (ready && fits && !aloneRunning) {
          waiting.splice(i, 1);
          used += stage.slots;
          running.set(stage.name, { stage, startedAt: Date.now() });
          say(`start ${stage.name} (${stage.slots} slot${stage.slots === 1 ? '' : 's'})`);
          void runStage(stage).then((o) => {
            used -= stage.slots;
            running.delete(stage.name);
            outcomes.set(stage.name, o);
            if (o.status === 'passed') say(`pass  ${stage.name} in ${clock(o.ms)}`);
            else say(`FAIL  ${stage.name} in ${clock(o.ms)}: ${o.detail}\n${tail(join(logs, stage.name + '.log'), 30)}`);
            pump();
          });
          continue;
        }
        i++;
      }
      if (running.size === 0 && waiting.length === 0) resolve();
    };
    pump();
  });
  clearInterval(heartbeat);

  // No stage may leave a browser behind (Playwright's, Lighthouse's, a test's).
  const browsersAt = Date.now();
  const leaks = scope.close();
  const browsersStage: Stage = { name: 'browsers', what: 'no browser outlives the run', slots: 0, typical: 0, run: [] };
  outcomes.set('browsers', {
    stage: browsersStage,
    status: leaks.length ? 'failed' : 'passed',
    startedAt: browsersAt,
    ms: Date.now() - browsersAt,
    detail: leaks.length ? `${leaks.length} browser process(es) left running` : '',
  });
  if (leaks.length) say(`FAIL  browsers: ${describeLeaks(leaks)}`);
  else say('pass  browsers: none left running');

  // The release report and gate read whatever evidence the stages wrote.
  const report: Stage = {
    name: 'release',
    what: 'verification report and release gate',
    slots: 1,
    typical: 5,
    run: [
      [tsx, 'verification/traceability/report.ts'],
      [tsx, 'scripts/release-check.ts'],
    ],
  };
  say('start release (report and gate)');
  const gate = await runStage(report);
  outcomes.set('release', gate);
  process.stdout.write(tail(join(logs, 'release.log'), 40) + '\n');

  const rows = [...outcomes.values()].sort((a, b) => a.startedAt - b.startedAt);
  const width = Math.max(...rows.map((r) => r.stage.name.length), 5);
  process.stdout.write(`\n${'stage'.padEnd(width)}  result   start    took     slots\n`);
  for (const r of rows) {
    process.stdout.write(`${r.stage.name.padEnd(width)}  ${r.status.padEnd(7)}  ${clock(r.startedAt - t0).padStart(6)}  ${clock(r.ms).padStart(6)}  ${String(r.stage.slots).padStart(5)}\n`);
  }
  const failed = rows.filter((r) => r.status !== 'passed');
  process.stdout.write(`${'total'.padEnd(width)}  ${failed.length ? 'FAILED ' : 'passed '}  ${''.padStart(6)}  ${clock(Date.now() - t0).padStart(6)}\n`);
  if (failed.length) process.stdout.write(`\nnot passed: ${failed.map((r) => r.stage.name).join(', ')} (logs in verification/reports/logs/)\n`);
  return failed.length ? 1 : 0;
}

const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invokedDirectly) process.exit(await main());
