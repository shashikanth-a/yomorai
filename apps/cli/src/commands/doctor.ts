import { existsSync, readFileSync } from 'node:fs';
import type { Command } from 'commander';
import { probeRole, providerForRole, resolveProfile, withPlanDefaults } from '@yomorai/ai';
import { modelPrice, priceBook } from '@yomorai/core';
import { CallSite, modelForCallSite, modelProfileWarnings } from '@yomorai/schemas';
import { describeTraceLimits, traceLimitsFromEnv } from '@yomorai/telemetry';
import type { RepoConfig } from '@yomorai/schemas';
import { CliExit, EXIT, errorMessage } from '../io.ts';
import { envSecrets } from '../local.ts';
import { loadLighthouse } from '../optional.ts';
import { abs, findConfigFile, readConfigFile, readProject } from '../project.ts';
import { RemoteClient } from '../remote.ts';
import { capturingRunner } from '../system.ts';
import { DEFAULT_OUT, deployConfigDrift } from '../deploy-config.ts';
import { checkWorkerConfig } from '../worker-config.ts';
import { ACCOUNT_ID_PLACEHOLDER } from './init.ts';
import type { Ctx } from './context.ts';

export interface Check {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  reason: string;
  optional?: true;
}

import { MIN_NODE } from '../release.ts';
const keyName = (role: NonNullable<RepoConfig['models']['visual']>): string =>
  role.apiKeySecret ?? (role.provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : role.provider === 'workers-ai' ? 'CLOUDFLARE_API_TOKEN' : 'MODEL_API_KEY');

export async function runChecks(ctx: Ctx, flags: { config?: string; url?: string }): Promise<Check[]> {
  const { io } = ctx;
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], reason: string, optional = false) => void checks.push({ name, status, reason, ...(optional ? { optional: true as const } : {}) });

  // Node: the local store uses the built-in SQLite module.
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const nodeOk = major > MIN_NODE[0]! || (major === MIN_NODE[0] && minor >= MIN_NODE[1]!);
  add('node', nodeOk ? 'pass' : 'fail', 'Node ' + process.versions.node + (nodeOk ? '' : ' is too old: ' + MIN_NODE.join('.') + ' or newer is needed (this release requires it)'));

  let config: RepoConfig | null = null;
  try {
    const path = findConfigFile(io, flags.config);
    if (!path) add('config', 'warn', 'no configuration file found in ' + io.cwd + '; run `yomorai init`');
    else {
      const loaded = await readConfigFile(path);
      config = loaded.config;
      const placeholder = [...config.environments.production.origins, ...config.environments.preview.origins].some((o) => o.endsWith('.example.com'));
      // CLI-008: a value `init` could not detect is left as a marked placeholder.
      const account = [...config.environments.production.discovery, ...config.environments.preview.discovery].some((d) => 'accountId' in d && d.accountId === ACCOUNT_ID_PLACEHOLDER);
      const left = [placeholder ? 'placeholder origins (example.com)' : null, account ? 'the placeholder accountId ' + ACCOUNT_ID_PLACEHOLDER : null].filter(Boolean);
      add('config', left.length ? 'warn' : 'pass', path + ' is valid (version ' + loaded.version + ')' + (left.length ? ' but still has ' + left.join(' and ') + '; edit them' : ''));
    }
  } catch (error) {
    add('config', 'fail', errorMessage(error));
  }

  try {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch({ headless: true });
    const version = browser.version();
    await browser.close();
    add('chromium', 'pass', 'Chromium ' + version + ' launches');
  } catch (error) {
    add('chromium', 'fail', 'Chromium did not launch (' + errorMessage(error).split('\n')[0] + '); run `yomorai install-browser`');
  }

  const lighthouse = await loadLighthouse();
  add(
    'lighthouse',
    lighthouse.provider ? 'pass' : 'warn',
    lighthouse.provider ? 'performance measurement is available (' + lighthouse.detail + ')' : lighthouse.detail + '; performance will be reported as skipped',
  );

  // MODEL-002: a configured model that cannot be used is a failure. Nothing is substituted.
  for (const name of ['visual', 'reasoning'] as const) {
    const role = config?.models[name];
    if (!role) {
      add(
        'model:' + name,
        config ? 'warn' : 'warn',
        config
          ? 'no ' + name + ' model is configured; ' + (name === 'visual' ? 'visual differences are reported without a description' : 'findings rest on deterministic analysis only')
          : 'not checked: no valid configuration',
      );
      continue;
    }
    const label = role.provider + ' model "' + role.model + '"';
    if (!io.env[keyName(role)]) {
      add('model:' + name, 'fail', label + ' cannot be reached: ' + keyName(role) + ' is not set');
      continue;
    }
    try {
      const provider = await providerForRole(role, { secrets: envSecrets(io.env), fetch: io.fetch, ...(io.env.CLOUDFLARE_ACCOUNT_ID ? { cloudflareAccountId: io.env.CLOUDFLARE_ACCOUNT_ID } : {}) });
      const caps = await probeRole(provider, name);
      if (caps.ok) add('model:' + name, 'pass', label + ' is available' + (name === 'visual' ? ' and accepts images' : '') + ' and returns JSON');
      else {
        const why = !caps.reachable
          ? 'the provider is not reachable'
          : !caps.modelFound
            ? 'the model is not available from the provider'
            : name === 'visual' && !caps.imageInput
              ? 'the model does not accept image input'
              : 'the model does not return JSON';
        add('model:' + name, 'fail', label + ' is unusable: ' + why + (caps.detail ? ' (' + caps.detail + ')' : ''));
      }
    } catch (error) {
      add('model:' + name, 'fail', label + ' is unusable: ' + errorMessage(error));
    }
  }

  // MODEL-014: the call profiles in force; VERIFY-012: the judge's family; BUDGET-007: every model is priced.
  if (config) {
    const book = priceBook(config.budgets.prices ?? null);
    // CLASS-020: the linker as a local review resolves it (no plan): `models.linker`, else the reasoning model.
    const models = withPlanDefaults(config.models, null);
    for (const [name, role] of [
      ['visual', models.visual],
      ['reasoning', models.reasoning],
      ['judge', models.judge],
      ['linker', models.linker],
      ['linker fallback', models.linker?.fallback],
      ['reasoning fallback', models.reasoning?.fallback],
      ['visual fallback', models.visual?.fallback],
    ] as const) {
      if (!role) continue;
      if (!modelPrice(book, role.provider, role.model))
        add(
          'price:' + name,
          'fail',
          'model "' + role.model + '" has no price in price table ' + book.version + ' (' + book.date + '); it would not be called (unpriced_operation). Add it under budgets.prices.',
        );
    }
    const sites = CallSite.options.filter((site) => modelForCallSite(models, site));
    if (sites.length) {
      const lines = sites.map((site) => {
        const m = modelForCallSite(models, site)!;
        const p = resolveProfile(models, site, m.model);
        return site + ': ' + m.model + ' effort ' + p.effort + ', ' + p.maxOutputTokens + ' output tokens, ' + p.structuredOutput;
      });
      add('model:profiles', 'pass', lines.join('; '));
    }
    for (const warning of modelProfileWarnings(config.models)) add('model:judge', 'warn', warning);
  }

  // Trace destination, when one is configured.
  const traceUrl =
    io.env.LANGFUSE_PUBLIC_KEY && io.env.LANGFUSE_SECRET_KEY ? (io.env.LANGFUSE_BASE_URL ?? io.env.LANGFUSE_HOST ?? 'https://cloud.langfuse.com') : io.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  // LIFE-016, LIFE-017, LIFE-018: the effective sample rate and content level; an invalid value is an error.
  const limits = traceLimitsFromEnv(io.env);
  add('tracing:limits', limits.problems.length ? 'fail' : 'pass', describeTraceLimits(limits) + (limits.problems.length ? '; ' + limits.problems.join('; ') : ''));
  if (!traceUrl) add('tracing', 'pass', 'no trace destination is configured; tracing is off');
  else if (limits.content === 'none') add('tracing', 'pass', 'YOMORAI_TRACE_CONTENT is none; nothing is exported');
  else {
    let origin = traceUrl;
    try {
      origin = new URL(traceUrl).origin;
      const res = await io.fetch(origin, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      await res.body?.cancel().catch(() => {});
      add('tracing', 'pass', origin + ' is reachable (HTTP ' + res.status + ')');
    } catch (error) {
      add('tracing', 'fail', 'the trace destination ' + origin + ' is not reachable (' + (error instanceof Error ? error.name : 'error') + ')');
    }
  }

  // Remote deployment health and schema status, when one is linked.
  let url: string | undefined;
  try {
    url = flags.url ?? io.env.YOMORAI_URL ?? readProject(io).url;
  } catch (error) {
    add('deployment', 'fail', errorMessage(error));
  }
  if (!url) {
    if (!checks.some((c) => c.name === 'deployment')) add('deployment', 'pass', 'no deployment is linked; reviews run locally');
  } else {
    try {
      const health = await new RemoteClient({ baseUrl: url, token: null, fetch: io.fetch }).health();
      if (!health.ok) add('deployment', 'fail', url + ' reports that it is not healthy');
      else if (!health.schema?.upToDate)
        add('deployment', 'fail', url + ' has a database schema at version ' + health.schema?.current + ' but needs ' + health.schema?.expected + '; apply migrations');
      else add('deployment', 'pass', url + ' is healthy; schema version ' + health.schema.current + ' is up to date');
    } catch (error) {
      add('deployment', 'fail', url + ': ' + errorMessage(error));
    }
  }

  // DEPLOYOPS-006: the Cloudflare configuration in this checkout, when there is one.
  const workerConfig = io.env.YOMORAI_WRANGLER_CONFIG ?? abs(io, 'apps/worker/wrangler.jsonc');
  if (existsSync(workerConfig)) {
    const plan = io.env.CLOUDFLARE_PLAN === 'free' ? 'free' : 'paid';
    const c = checkWorkerConfig(readFileSync(workerConfig, 'utf8'), plan);
    add('worker-config', c.status, workerConfig + ' (' + plan + ' plan): ' + c.reason, true);
    // DEPLOYOPS-012: the deployment's own configuration against what the template requires.
    const deployConfig = io.env.YOMORAI_DEPLOY_CONFIG ?? abs(io, DEFAULT_OUT);
    if (existsSync(deployConfig)) {
      const drift = deployConfigDrift(readFileSync(workerConfig, 'utf8'), readFileSync(deployConfig, 'utf8'));
      const status = drift.some((d) => d.status === 'fail') ? 'fail' : drift.length ? 'warn' : 'pass';
      add(
        'deploy-config',
        status,
        deployConfig +
          (drift.length
            ? ' differs from ' + workerConfig + ': ' + drift.map((d) => d.message).join('; ') + (status === 'fail' ? '. Run `yomorai deploy-config` to regenerate it.' : '')
            : ' has the routing, bindings and Durable Object migrations ' + workerConfig + ' requires'),
        true,
      );
    }
  }

  // Contributors only: the formal models need Java and the TLA+ tools.
  const run = io.run ?? capturingRunner(io);
  const java = await run('java', ['-version'], { cwd: io.cwd }).catch(() => ({ code: 127, stdout: '', stderr: '' }));
  add(
    'java',
    java.code === 0 ? 'pass' : 'warn',
    java.code === 0 ? 'Java is installed (' + ((java.stderr || java.stdout).split('\n')[0] ?? '').trim() + ')' : 'Java was not found; it is needed only to run the formal models (pnpm tlc)',
    true,
  );
  const jar = io.env.TLA_TOOLS_JAR ?? abs(io, 'formal/.tools/tla2tools.jar');
  add(
    'tla-tools',
    existsSync(jar) ? 'pass' : 'warn',
    existsSync(jar) ? 'TLA+ tools found at ' + jar : 'TLA+ tools not found at ' + jar + '; `pnpm tlc` downloads them. Needed only by contributors',
    true,
  );
  return checks;
}

export function registerDoctor(program: Command, ctx: Ctx): void {
  program
    .command('doctor')
    .description('Check that this machine and the linked deployment can run reviews')
    .option('--config <path>', 'configuration file')
    .option('--url <deployment>', 'deployment to check (default: YOMORAI_URL or the linked project)')
    .option('--json', 'machine-readable output')
    .addHelpText('after', '\nExits 0 only when no check failed. Warnings do not fail.')
    .action(async (flags: { config?: string; url?: string; json?: boolean }) => {
      const checks = await runChecks(ctx, flags);
      const failed = checks.filter((c) => c.status === 'fail');
      if (flags.json) ctx.out.json({ ok: failed.length === 0, checks });
      else {
        for (const c of checks) ctx.out.out((c.status === 'pass' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL') + '  ' + c.name.padEnd(16) + c.reason + (c.optional ? ' [optional]' : ''));
        ctx.out.out('');
        ctx.out.out(failed.length ? failed.length + ' check(s) failed.' : 'No check failed.');
      }
      if (failed.length) throw new CliExit(EXIT.findings);
    });
}
