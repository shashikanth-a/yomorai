/**
 * Attacks on the verification tooling itself (VERIFY-001, -002, -003, -005,
 * -007). Every check here runs the real scripts — the traceability check, the
 * TLC runner, the mutation catalogue check and the release gate — as child
 * processes against tampered inputs in temporary directories, never against
 * the repository's own reports.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { CATALOGUE } from '../mutations/catalogue.ts';
import { buildRegistry, type RegistryEntry } from '../traceability/lib.ts';
import { METHOD_LOCATIONS, MODEL, MUTATION, type Method } from '../traceability/plan.ts';
import { parseJUnit, requirementStatus, type Evidence, type TestResult, type TlcResult } from '../traceability/status.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const tsx = join(root, 'node_modules', '.bin', 'tsx');
const scratch = mkdtempSync(join(tmpdir(), 'yomorai-gate-attack-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let n = 0;
const fresh = (label: string): string => {
  const dir = join(scratch, `${label}-${++n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const write = (path: string, text: string): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const copy = (from: string, to: string): void => {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
};
const out = (r: SpawnSyncReturns<string>): string => r.stdout + r.stderr;
/** Source of a test tagged with `tags`. Assembled at run time: the repository's own tag scanner reads this file. */
const taggedTest = (tags: string, title: string): string => ['it', `('[${tags}] ${title}', () => {});`].join('') + '\n';
const runTsx = (script: string, args: string[], cwd = root): SpawnSyncReturns<string> =>
  spawnSync(tsx, [script, ...args], { cwd, encoding: 'utf8', timeout: 120_000, env: { ...process.env, CI: '' } });

/* --------------------------------------------- a miniature repository */

/** A repository with the real traceability and gate scripts, its own specs, tasks and tests. */
function miniRepo(specs: Record<string, string>, tasks: string): string {
  const dir = fresh('repo');
  for (const f of ['check.ts', 'lib.ts', 'plan.ts', 'status.ts']) copy(join(root, 'verification/traceability', f), join(dir, 'verification/traceability', f));
  copy(join(root, 'scripts/release-check.ts'), join(dir, 'scripts/release-check.ts'));
  symlinkSync(join(root, 'node_modules'), join(dir, 'node_modules'), 'dir');
  for (const [capability, text] of Object.entries(specs)) write(join(dir, 'openspec/changes/demo/specs', capability, 'spec.md'), text);
  write(join(dir, 'openspec/changes/demo/tasks.md'), tasks);
  return dir;
}

const requirement = (id: string, title: string, critical = false) =>
  `### Requirement: ${title}\nID ${id}${critical ? ' (critical)' : ''}. The system SHALL do ${title.toLowerCase()} in every case that matters.\n\n#### Scenario: ${title} happens\n- **WHEN** it is asked\n- **THEN** it does it\n\n`;
const spec = (...reqs: string[]) => `# Spec Delta\n\n## ADDED Requirements\n\n${reqs.join('')}`;

const traceability = (dir: string, ...args: string[]) => runTsx(join(dir, 'verification/traceability/check.ts'), args, dir);

describe('traceability check under attack', () => {
  const base = () => {
    const dir = miniRepo({ alpha: spec(requirement('DEMO-001', 'Thing one', true), requirement('DEMO-002', 'Thing two')) }, '# Tasks\n\n- [x] 1.1 Build both things [DEMO-001, DEMO-002]\n');
    expect(traceability(dir, '--write').status).toBe(0);
    return dir;
  };

  it('[VERIFY-001] a consistent miniature repository passes, so every failure below is caused by its attack', () => {
    const dir = base();
    const r = traceability(dir);
    expect(out(r)).toContain('Traceability: ok (2 requirements, 1 critical)');
    expect(r.status).toBe(0);
  }, 60_000);

  it('[VERIFY-001] a hand-edited registry is rejected: criticality flipped, a method dropped, a status written in', () => {
    const tampers: ((yaml: string) => string)[] = [(y) => y.replace('critical: true', 'critical: false'), (y) => y.replace(/\n {6}- adversarial/, ''), (y) => y + '    status: verified\n'];
    for (const tamper of tampers) {
      const dir = base();
      const path = join(dir, 'verification/traceability/requirements.yaml');
      const before = readFileSync(path, 'utf8');
      const after = tamper(before);
      expect(after).not.toBe(before);
      writeFileSync(path, after);
      const r = traceability(dir);
      expect(r.status).toBe(1);
      expect(out(r)).toContain('requirements.yaml differs from what the specs generate');
    }
  }, 60_000);

  it('[VERIFY-001] a requirement removed from the registry, or added to a spec without one, is named', () => {
    const dir = base();
    // The registry as it was generated before DEMO-002 existed, then DEMO-003 is added to the spec.
    const specPath = join(dir, 'openspec/changes/demo/specs/alpha/spec.md');
    writeFileSync(specPath, spec(requirement('DEMO-001', 'Thing one', true)));
    write(join(dir, 'openspec/changes/demo/tasks.md'), '# Tasks\n\n- [x] 1.1 Build it [DEMO-001]\n');
    expect(traceability(dir, '--write').status).toBe(0);
    writeFileSync(specPath, spec(requirement('DEMO-001', 'Thing one', true), requirement('DEMO-002', 'Thing two'), requirement('DEMO-003', 'Thing three')));
    write(join(dir, 'openspec/changes/demo/tasks.md'), '# Tasks\n\n- [x] 1.1 Build them [DEMO-001..003]\n');
    const r = traceability(dir);
    expect(r.status).toBe(1);
    expect(out(r)).toContain('DEMO-002 is in the specs but not in the registry');
    expect(out(r)).toContain('DEMO-003 is in the specs but not in the registry');
  }, 60_000);

  it('[VERIFY-001] a registry entry whose requirement left the specs is named', () => {
    const dir = base();
    writeFileSync(join(dir, 'openspec/changes/demo/specs/alpha/spec.md'), spec(requirement('DEMO-001', 'Thing one', true)));
    const r = traceability(dir);
    expect(r.status).toBe(1);
    expect(out(r)).toContain('DEMO-002 is in the registry but not in the specs');
  }, 60_000);

  it('[VERIFY-001] an unknown ID hidden in a comma list of a test title is found', () => {
    const dir = base();
    write(join(dir, 'packages/demo/src/demo.test.ts'), taggedTest('DEMO-001, DEMO-404', 'does the thing'));
    const r = traceability(dir);
    expect(r.status).toBe(1);
    expect(out(r)).toContain('packages/demo/src/demo.test.ts:1 is tagged with unknown requirement DEMO-404');
    expect(out(r)).not.toContain('unknown requirement DEMO-001');
  }, 60_000);

  it('[VERIFY-001] a duplicated requirement ID and a requirement no task references both fail the check', () => {
    const dup = base();
    write(join(dup, 'openspec/changes/demo/specs/beta/spec.md'), spec(requirement('DEMO-001', 'Thing one again')));
    const r1 = traceability(dup);
    expect(r1.status).not.toBe(0);
    expect(out(r1)).toContain('duplicate requirement IDs: DEMO-001');

    const untasked = base();
    write(join(untasked, 'openspec/changes/demo/tasks.md'), '# Tasks\n\n- [x] 1.1 Build one thing [DEMO-001]\n');
    const r2 = traceability(untasked);
    expect(r2.status).toBe(1);
    expect(out(r2)).toContain('DEMO-002 is not referenced by any task');
  }, 60_000);
});

/* ------------------------------------------------ status from evidence */

const registry = buildRegistry(root);
const req = (id: string): RegistryEntry => registry.requirements.find((r) => r.id === id)!;
const fileFor = (m: Exclude<Method, 'model' | 'mutation'>, id: string): string => {
  const dir = METHOD_LOCATIONS[m][0]!;
  return dir === 'packages/' ? `packages/demo/src/${id}.test.ts` : `${dir}${id}.test.ts`;
};
const passingTests = (r: RegistryEntry): TestResult[] =>
  r.methods
    .filter((m): m is Exclude<Method, 'model' | 'mutation'> => m !== 'model' && m !== 'mutation')
    .map((m) => ({ file: fileFor(m, r.id), title: `[${r.id}] behaves as specified`, outcome: 'passed' }));

function tlcFor(models: string[] = [...new Set(Object.values(MODEL).map((m) => m.model))]): TlcResult[] {
  return models.flatMap((model) => {
    const checks = [
      ...new Set(
        Object.values(MODEL)
          .filter((m) => m.model === model)
          .flatMap((m) => m.checks),
      ),
    ];
    return [
      { model, config: 'MC.cfg', expected: 'pass' as const, result: 'pass' as const, checks, states: 1000, detail: '' },
      { model, config: 'MC_bug.cfg', expected: 'violated' as const, result: 'violated' as const, checks, states: 10, detail: `Invariant ${checks[0]} is violated` },
    ];
  });
}
const allKilled = () => [...new Set(Object.values(MUTATION))].map((name) => ({ name, killed: true }));
const greenEvidence = (): Evidence => ({ tests: registry.requirements.flatMap(passingTests), tlc: tlcFor(), mutations: allKilled() });

describe('requirement status under attack', () => {
  // AUDIT-003 is critical and needs acceptance and adversarial evidence; LIFE-007 needs a model, properties and a mutation.
  it('[VERIFY-002] the synthetic evidence used below verifies the requirements it is built for', () => {
    expect(requirementStatus(req('AUDIT-003'), greenEvidence()).status).toBe('verified');
    expect(requirementStatus(req('LIFE-007'), greenEvidence()).status).toBe('verified');
  });

  it('[VERIFY-002] a critical requirement whose only acceptance test was skipped is unverified, and a skipped test next to a passing one still blocks', () => {
    const only: Evidence = { tests: [{ file: fileFor('acceptance', 'x'), title: '[AUDIT-003] chain verified', outcome: 'skipped' }], tlc: null, mutations: null };
    expect(requirementStatus({ ...req('AUDIT-003'), methods: ['acceptance'] }, only).status).toBe('unverified');

    const ev = greenEvidence();
    ev.tests!.push({ file: fileFor('adversarial', 'y'), title: '[AUDIT-003] reordered chain', outcome: 'skipped' });
    const s = requirementStatus(req('AUDIT-003'), ev);
    expect(s.status).toBe('partially_verified');
    expect(s.methods.find((m) => m.method === 'adversarial')!.reason).toBe('1 tagged test(s) skipped');
  });

  it('[VERIFY-002] a test that passed in one report and failed in another makes the requirement failing', () => {
    const ev = greenEvidence();
    const t = ev.tests!.find((x) => x.title.startsWith('[AUDIT-003]') && x.file.startsWith('verification/adversarial/'))!;
    ev.tests!.push({ ...t, outcome: 'failed' });
    expect(requirementStatus(req('AUDIT-003'), ev).status).toBe('failing');
  });

  it('[VERIFY-002] evidence of the wrong kind does not count: adversarial and property tags outside their directories', () => {
    const ev = greenEvidence();
    ev.tests = ev.tests!.map((t) => (t.title.startsWith('[AUDIT-003]') && t.file.startsWith('verification/adversarial/') ? { ...t, file: 'packages/storage/src/audit.test.ts' } : t));
    expect(requirementStatus(req('AUDIT-003'), ev).methods.find((m) => m.method === 'adversarial')).toMatchObject({ satisfied: false });

    const ev2 = greenEvidence();
    ev2.tests = ev2.tests!.map((t) => (t.title.startsWith('[LIFE-007]') && t.file.startsWith('verification/model-based/') ? { ...t, file: 'verification/e2e/LIFE-007.e2e.test.ts' } : t));
    expect(requirementStatus(req('LIFE-007'), ev2).status).toBe('partially_verified');
  });

  it('[VERIFY-002] look-alike tags do not count as evidence', () => {
    for (const title of ['[AUDIT-0031] chain', '[XAUDIT-003] chain', 'AUDIT-003 chain', '[audit-003] chain', '(AUDIT-003) chain', '[AUDIT-003 ] chain', '[AUDIT-003; LIFE-007] chain']) {
      const ev = greenEvidence();
      ev.tests = ev.tests!.map((t) => (t.title.startsWith('[AUDIT-003]') && t.file.startsWith('verification/adversarial/') ? { ...t, title } : t));
      expect(requirementStatus(req('AUDIT-003'), ev).status, title).toBe('partially_verified');
    }
  });

  it('[VERIFY-002] existing implementation code and listed artifacts never count: no results means unverified', () => {
    const r = req('AUDIT-003');
    // The artifacts name real files in the repository; status ignores them.
    expect(r.artifacts.length).toBeGreaterThan(0);
    expect(requirementStatus(r, { tests: null, tlc: null, mutations: null }).status).toBe('unverified');
    expect(requirementStatus(r, { tests: [], tlc: tlcFor(), mutations: allKilled() }).status).toBe('unverified');
  });

  it('[VERIFY-002] JUnit outcomes: errors are failures, skipped is skipped, and escaped markup in output is not an outcome', () => {
    const xml = `<?xml version="1.0"?><testsuites><testsuite name="s">
      <testcase classname="verification/adversarial/a.test.ts" name="[AUDIT-003] a"><error message="boom"/></testcase>
      <testcase classname="verification/adversarial/a.test.ts" name="[AUDIT-003] b"><skipped message="later"/></testcase>
      <testcase classname="verification/adversarial/a.test.ts" name="[AUDIT-003] c"><system-out>&lt;failure&gt; &lt;skipped/&gt;</system-out></testcase>
      <testcase classname="ignored" file="verification/adversarial/b.test.ts" name="[AUDIT-003] d"/>
    </testsuite></testsuites>`;
    expect(parseJUnit(xml).map((t) => [t.file, t.outcome])).toEqual([
      ['verification/adversarial/a.test.ts', 'failed'],
      ['verification/adversarial/a.test.ts', 'skipped'],
      ['verification/adversarial/a.test.ts', 'passed'],
      ['verification/adversarial/b.test.ts', 'passed'],
    ]);
    // An absolute path under the repository root is made relative before its kind is decided.
    expect(parseJUnit(`<testcase file="${root}verification/adversarial/c.test.ts" name="x"/>`, root)[0]!.file).toBe('verification/adversarial/c.test.ts');
  });
});

/* ----------------------------------------------------- the TLC runner */

/**
 * The repository's TLC jar, verified (and downloaded when missing or of another version) by the runner itself
 * (a fresh checkout, such as a CI job, has none; the copies below link to it).
 */
let tlcJarChecked = false;
function ensureTlcJar(): void {
  // The runner itself checks the jar against its pinned checksum and fetches it again when it does not match (a
  // jar of another version left in the checkout); once per test process.
  if (tlcJarChecked && existsSync(join(root, 'formal/.tools/tla2tools.jar'))) return;
  tlcJarChecked = true;
  const report = join(fresh('tlc-jar'), 'tlc.json');
  const r = spawnSync('bash', [join(root, 'formal/run-tlc.sh')], { encoding: 'utf8', timeout: 240_000, env: { ...process.env, TLC_MODELS: 'selftest:Trivial', TLC_REPORT: report } });
  if (!existsSync(join(root, 'formal/.tools/tla2tools.jar'))) throw new Error('could not fetch the TLC jar: ' + (r.stderr || r.stdout).slice(-600));
}

/** A copy of formal/ with the given models, the real runner and the real (checksummed) TLC jar. */
function formalCopy(models: [dir: string, module: string][], edit?: (dir: string) => void): string {
  const dir = fresh('formal');
  copy(join(root, 'formal/run-tlc.sh'), join(dir, 'formal/run-tlc.sh'));
  mkdirSync(join(dir, 'formal/.tools'), { recursive: true });
  ensureTlcJar();
  symlinkSync(join(root, 'formal/.tools/tla2tools.jar'), join(dir, 'formal/.tools/tla2tools.jar'));
  for (const [model, module] of models) {
    for (const f of ['MC.cfg', 'MC_bug.cfg', `${module}.tla`]) copy(join(root, 'formal', model, f), join(dir, 'formal', model, f));
  }
  edit?.(join(dir, 'formal'));
  return dir;
}
const tlc = (dir: string, models: string, env: Record<string, string> = {}) => {
  const report = join(dir, 'tlc.json');
  const r = spawnSync('bash', [join(dir, 'formal/run-tlc.sh')], { encoding: 'utf8', timeout: 240_000, env: { ...process.env, ...env, TLC_MODELS: models, TLC_REPORT: report } });
  return { r, results: JSON.parse(readFileSync(report, 'utf8')) as TlcResult[] };
};

/** A `java` that prints whatever log it is given, without checking anything. */
function fakeJava(dir: string, script: string): string {
  const bin = join(dir, 'fakebin');
  write(join(bin, 'java'), `#!/usr/bin/env bash\n${script}\n`);
  chmodSync(join(bin, 'java'), 0o755);
  return `${bin}:${process.env.PATH ?? ''}`;
}

describe('TLC runner under attack', () => {
  it('[VERIFY-003] a model changed to allow publishing a stale SHA yields a counterexample and fails the run', () => {
    const dir = formalCopy([['execution', 'Execution']], (formal) => {
      const path = join(formal, 'execution/Execution.tla');
      const before = readFileSync(path, 'utf8');
      // Publication no longer requires the review to be current: a superseded review whose stages finished may publish.
      const after = before.replace('Publish(s) == /\\ review[s] = "running"', 'Publish(s) == /\\ review[s] \\in {"running", "superseded"}').replace('/\\ (Bug \\/ s = known)', '/\\ TRUE');
      expect(after).not.toBe(before);
      writeFileSync(path, after);
    });
    const { r, results } = tlc(dir, 'execution:Execution');
    expect(r.status).toBe(1);
    const main = results.find((x) => x.config === 'MC.cfg')!;
    expect(main).toMatchObject({ expected: 'pass', result: 'violated', detail: 'Invariant NoPublishWhenStale is violated' });
    expect(out(r)).toMatch(/FAIL\s+execution\s+MC\s+violated Invariant NoPublishWhenStale is violated/);
  }, 240_000);

  it('[VERIFY-003] a fake checker that claims success for everything is caught by the planted-bug configuration', () => {
    const dir = formalCopy([['selftest', 'Trivial']]);
    const PATH = fakeJava(dir, 'echo "Model checking completed. No error has been found."\necho "12 states generated, 7 distinct states found, 0 states left on queue."');
    const { r, results } = tlc(dir, 'selftest:Trivial', { PATH });
    expect(r.status).toBe(1);
    expect(results.find((x) => x.config === 'MC_bug.cfg')).toMatchObject({ expected: 'violated', result: 'pass' });
  });

  it('[VERIFY-003] a log that claims success without having explored any state is an error, not a pass', () => {
    const dir = formalCopy([['selftest', 'Trivial']]);
    const PATH = fakeJava(dir, 'case "$*" in *MC_bug*) echo "Error: Invariant Bounded is violated.";; *) echo "Model checking completed. No error has been found.";; esac');
    const { r, results } = tlc(dir, 'selftest:Trivial', { PATH });
    expect(r.status).toBe(1);
    expect(results.find((x) => x.config === 'MC.cfg')).toMatchObject({ result: 'error', states: null, detail: 'TLC reported success without a state count' });
  });

  it('[VERIFY-003] a checker that crashes or a model that does not parse is an error', () => {
    const crash = formalCopy([['selftest', 'Trivial']]);
    const PATH = fakeJava(crash, 'echo "Exception in thread main java.lang.OutOfMemoryError"; exit 1');
    const a = tlc(crash, 'selftest:Trivial', { PATH });
    expect(a.r.status).toBe(1);
    expect(a.results.map((x) => x.result)).toEqual(['error', 'error']);

    const broken = formalCopy([['selftest', 'Trivial']]);
    write(join(broken, 'formal/selftest/Trivial.tla'), readFileSync(join(root, 'formal/selftest/Trivial.tla'), 'utf8').replace('Next ==', 'Next =='.concat(' /\\ (')));
    const b = tlc(broken, 'selftest:Trivial');
    expect(b.r.status).toBe(1);
    expect(b.results.map((x) => x.result)).toEqual(['error', 'error']);
  }, 120_000);

  it('[VERIFY-003] results that do not cover a requirement’s invariants, or whose planted bug went unnoticed, do not verify it', () => {
    const r = req('LIFE-007');
    const ok = greenEvidence();
    expect(requirementStatus(r, ok).status).toBe('verified');
    const variants: [string, TlcResult[]][] = [
      ['invariant not in MC.cfg', tlcFor().map((t) => (t.model === 'execution' ? { ...t, checks: t.checks.filter((c) => c !== 'NoPublishWhenStale') } : t))],
      ['no checks parsed', tlcFor().map((t) => (t.model === 'execution' ? { ...t, checks: [] } : t))],
      ['planted bug missing', tlcFor().filter((t) => !(t.model === 'execution' && t.config === 'MC_bug.cfg'))],
      ['planted bug passed', tlcFor().map((t) => (t.model === 'execution' && t.expected === 'violated' ? { ...t, result: 'pass' as const } : t))],
      ['planted bug errored', tlcFor().map((t) => (t.model === 'execution' && t.expected === 'violated' ? { ...t, result: 'error' as const } : t))],
      // A second planted bug of the same model that went unnoticed is as bad as the first.
      [
        'one of several planted bugs passed',
        [...tlcFor(), { model: 'execution', config: 'MC_bug_other.cfg', expected: 'violated' as const, result: 'pass' as const, checks: ['NoPublishWhenStale'], states: 3, detail: '' }],
      ],
      ['model not checked', tlcFor().filter((t) => t.model !== 'execution')],
    ];
    for (const [label, tlcResults] of variants) expect(requirementStatus(r, { ...ok, tlc: tlcResults }).status, label).not.toBe('verified');
    expect(requirementStatus(r, { ...ok, tlc: tlcFor().map((t) => (t.model === 'execution' && t.expected === 'pass' ? { ...t, result: 'violated' as const } : t)) }).status).toBe('failing');
  });
});

/* ------------------------------------------------ the mutation catalogue */

/** A repository holding the real mutation tooling, the plan, and every file the catalogue names. */
function mutationRepo(): string {
  const dir = fresh('mutations');
  for (const f of ['run.ts', 'check.ts', 'catalogue.ts']) copy(join(root, 'verification/mutations', f), join(dir, 'verification/mutations', f));
  copy(join(root, 'verification/traceability/plan.ts'), join(dir, 'verification/traceability/plan.ts'));
  for (const m of CATALOGUE) for (const f of [m.file, ...m.tests]) copy(join(root, f), join(dir, f));
  return dir;
}
const catalogueCheck = (dir: string) => runTsx(join(dir, 'verification/mutations/run.ts'), ['--check'], dir);

describe('mutation catalogue under attack', () => {
  it('[VERIFY-005] the copied catalogue is consistent before it is attacked', () => {
    const r = catalogueCheck(mutationRepo());
    expect(out(r)).toContain('Mutation catalogue: ok');
    expect(r.status).toBe(0);
  }, 60_000);

  it('[VERIFY-005] a mutation whose find string no longer matches the source is refused before anything runs, never counted as killed', () => {
    const m = CATALOGUE.find((x) => x.name === 'skip-budget-reservation') ?? CATALOGUE[0]!;
    const dir = mutationRepo();
    const path = join(dir, m.file);
    // The code moved on: the guarded line was reformatted.
    const moved = m.find.replace(' ', '  ');
    expect(moved).not.toBe(m.find);
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(m.find, () => moved),
    );
    const r = catalogueCheck(dir);
    expect(r.status).toBe(2);
    expect(out(r)).toContain(`${m.name}: anchor occurs 0 times in ${m.file}`);
  }, 60_000);

  it('[VERIFY-005] an anchor that occurs twice, a missing test file, and a plan entry without a mutation are each refused', () => {
    const m = CATALOGUE[1]!;
    const twice = mutationRepo();
    writeFileSync(join(twice, m.file), readFileSync(join(twice, m.file), 'utf8') + '\n' + m.find + '\n');
    const a = catalogueCheck(twice);
    expect(a.status).toBe(2);
    expect(out(a)).toContain(`${m.name}: anchor occurs 2 times`);

    const noTest = mutationRepo();
    rmSync(join(noTest, m.tests[0]!));
    const b = catalogueCheck(noTest);
    expect(b.status).toBe(2);
    expect(out(b)).toContain(`${m.name}: test file does not exist: ${m.tests[0]}`);

    const dropped = mutationRepo();
    const cat = join(dropped, 'verification/mutations/catalogue.ts');
    const text = readFileSync(cat, 'utf8');
    writeFileSync(cat, text.replace(`name: '${m.name}'`, `name: '${m.name}-renamed'`));
    const c = catalogueCheck(dropped);
    expect(c.status).toBe(2);
    expect(out(c)).toContain(`${m.name}: planned for ${m.requirement} but missing from the catalogue`);
  }, 60_000);
});

/* -------------------------------------------------------- the release gate */

function junit(tests: TestResult[]): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const cases = tests.map((t) => {
    const body = t.outcome === 'failed' ? '<failure message="x"/>' : t.outcome === 'skipped' ? '<skipped/>' : '';
    return `  <testcase classname="${esc(t.file)}" file="${esc(t.file)}" name="${esc(t.title)}">${body}</testcase>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites><testsuite name="synthetic">\n${cases.join('\n')}\n</testsuite></testsuites>\n`;
}

function reportsDir(ev: Evidence): string {
  const dir = fresh('reports');
  if (ev.tests) write(join(dir, 'junit-synthetic.xml'), junit(ev.tests));
  if (ev.tlc) write(join(dir, 'tlc.json'), JSON.stringify(ev.tlc));
  if (ev.mutations) write(join(dir, 'mutations.json'), JSON.stringify(ev.mutations));
  return dir;
}
const gate = (dir: string, scriptRoot = root) => runTsx(join(scriptRoot, 'scripts/release-check.ts'), ['--reports', dir], scriptRoot);

describe('release gate under attack', () => {
  it('[VERIFY-007] complete passing evidence for every requirement passes the gate, so each block below is caused by its attack', () => {
    const r = gate(reportsDir(greenEvidence()));
    expect(out(r)).toContain('release gate: PASS');
    expect(r.status).toBe(0);
  }, 60_000);

  it('[VERIFY-007] one critical requirement that is only partially verified blocks the release and is named', () => {
    const ev = greenEvidence();
    ev.tests = ev.tests!.filter((t) => !(t.title.startsWith('[AUDIT-003]') && t.file.startsWith('verification/adversarial/')));
    const r = gate(reportsDir(ev));
    expect(r.status).toBe(1);
    expect(out(r)).toContain('AUDIT-003 (critical) is partially_verified — adversarial: no adversarial test tagged [AUDIT-003]');
  }, 60_000);

  it('[VERIFY-007, VERIFY-005] a surviving critical mutation, or one that errored or never ran, blocks the release', () => {
    const name = MUTATION['BUDGET-002']!;
    const survived = gate(reportsDir({ ...greenEvidence(), mutations: allKilled().map((m) => (m.name === name ? { ...m, killed: false } : m)) }));
    expect(survived.status).toBe(1);
    expect(out(survived)).toContain(`critical mutation ${name} survived`);

    // A duplicate entry cannot outvote a survivor.
    const dup = gate(reportsDir({ ...greenEvidence(), mutations: [...allKilled(), { name, killed: false }] }));
    expect(dup.status).toBe(1);
    expect(out(dup)).toContain(`critical mutation ${name} survived`);

    const missing = gate(reportsDir({ ...greenEvidence(), mutations: allKilled().filter((m) => m.name !== name) }));
    expect(missing.status).toBe(1);
    expect(out(missing)).toContain(`critical mutation ${name} was not run`);
  }, 90_000);

  it('[VERIFY-007] missing test, model-checking or mutation results each block the release; a missing directory too', () => {
    for (const [drop, message] of [
      ['tlc', 'no model checking results (tlc.json) were available'],
      ['mutations', 'no critical mutation results (mutations.json) were available'],
      ['tests', 'no test results (junit*.xml) were available'],
    ] as const) {
      const r = gate(reportsDir({ ...greenEvidence(), [drop]: null }));
      expect(r.status, drop).toBe(1);
      expect(out(r)).toContain(message);
    }
    const none = gate(join(scratch, 'does-not-exist'));
    expect(none.status).toBe(1);
    expect(out(none)).toContain('reports directory does not exist');
  }, 120_000);

  it('[VERIFY-007, VERIFY-003] a TLC result that differs from its expectation blocks the release, even for a model no requirement relies on', () => {
    const tlcResults = [...tlcFor(), { model: 'selftest', config: 'MC_bug.cfg', expected: 'violated' as const, result: 'pass' as const, checks: ['Bounded'], states: 4, detail: '' }];
    const r = gate(reportsDir({ ...greenEvidence(), tlc: tlcResults }));
    expect(r.status).toBe(1);
    expect(out(r)).toContain('TLC selftest/MC_bug.cfg: expected violated, got pass');
  }, 60_000);

  it('[VERIFY-007] a failing non-critical requirement blocks the release', () => {
    const victim = registry.requirements.find((r) => !r.critical)!;
    const ev = greenEvidence();
    ev.tests!.push({ file: fileFor('acceptance', victim.id), title: `[${victim.id}] regression`, outcome: 'failed' });
    const r = gate(reportsDir(ev));
    expect(r.status).toBe(1);
    expect(out(r)).toContain(`${victim.id} is failing`);
  }, 60_000);

  it('[VERIFY-007] a test tagged with an unknown requirement blocks the release', () => {
    const dir = miniRepo({ alpha: spec(requirement('DEMO-001', 'Thing one')) }, '# Tasks\n\n- [x] 1.1 Build it [DEMO-001]\n');
    const evidence: Evidence = {
      tests: [{ file: 'packages/demo/src/demo.test.ts', title: '[DEMO-001] does it', outcome: 'passed' }],
      tlc: [],
      mutations: allKilled(),
    };
    write(join(dir, 'packages/demo/src/demo.test.ts'), taggedTest('DEMO-001', 'does it'));
    const clean = gate(reportsDir(evidence), dir);
    expect(out(clean)).toContain('release gate: PASS');
    write(join(dir, 'packages/demo/src/other.test.ts'), taggedTest('DEMO-001, DEMO-777', 'does more'));
    const r = gate(reportsDir(evidence), dir);
    expect(r.status).toBe(1);
    expect(out(r)).toContain('test tagged with unknown requirement DEMO-777 (packages/demo/src/other.test.ts:1)');
  }, 60_000);
});
