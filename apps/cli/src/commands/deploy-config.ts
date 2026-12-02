import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import type { Command } from 'commander';
import { DeployValues, YomoraiError } from '@yomorai/schemas';
import { DEFAULT_OUT, DEFAULT_TEMPLATE, DEFAULT_VALUES, deployConfigDrift, generateDeployConfig, valuesFromExisting } from '../deploy-config.ts';
import { CliExit, EXIT } from '../io.ts';
import { abs } from '../project.ts';
import { parseJsonc } from '../worker-config.ts';
import type { Ctx } from './context.ts';

interface Flags {
  template?: string;
  values?: string;
  out?: string;
  check?: boolean;
  json?: boolean;
}

const VALUES_HEADER = `// Deployment values for \`yomorai deploy-config\` (DEPLOYOPS-012). Local: not committed, and no secrets.
// databaseId: what \`wrangler d1 create\` printed. vars: plain variables over the template's.
// durableObjectMigrations: the migrations this deployment has applied, in order; never edit an applied one.
`;

function readValues(path: string): ReturnType<typeof DeployValues.parse> {
  let raw: unknown;
  try {
    raw = parseJsonc(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new YomoraiError('invalid_config', path + ' is not valid JSONC: ' + (error instanceof Error ? error.message : String(error)));
  }
  const parsed = DeployValues.safeParse(raw);
  if (!parsed.success) throw new YomoraiError('invalid_config', path + ' is invalid: ' + parsed.error.issues.map((i) => (i.path.length ? i.path.join('.') + ': ' : '') + i.message).join('; '));
  return parsed.data;
}

/** DEPLOYOPS-012: `yomorai deploy-config`. */
export function registerDeployConfig(program: Command, ctx: Ctx): void {
  program
    .command('deploy-config')
    .description("Write the Worker's deployment configuration (wrangler.deploy.jsonc) from wrangler.jsonc and a local values file")
    .option('--template <path>', 'the committed Worker configuration', DEFAULT_TEMPLATE)
    .option('--values <path>', 'the local deployment values (created from an existing --out file when missing)', DEFAULT_VALUES)
    .option('--out <path>', 'the configuration to write', DEFAULT_OUT)
    .option('--check', 'write nothing; exit 1 when the file differs from what would be written or drifts from the template')
    .option('--json', 'machine-readable output')
    .addHelpText('after', '\nDeploy with: wrangler deploy --config wrangler.deploy.jsonc (in apps/worker).')
    .action(async (flags: Flags) => {
      const { io, out } = ctx;
      const log = (text: string) => (flags.json ? out.err(text) : out.out(text));
      const templatePath = abs(io, flags.template ?? DEFAULT_TEMPLATE);
      const valuesPath = abs(io, flags.values ?? DEFAULT_VALUES);
      const outPath = abs(io, flags.out ?? DEFAULT_OUT);
      if (!existsSync(templatePath)) throw new YomoraiError('invalid_config', templatePath + ' does not exist; run this in a checkout of the repository or pass --template.');
      const templateText = readFileSync(templatePath, 'utf8');
      const written: string[] = [];

      if (!existsSync(valuesPath)) {
        if (!existsSync(outPath))
          throw new YomoraiError('invalid_config', valuesPath + ' does not exist. Create it with at least { "databaseId": "<id from wrangler d1 create>" }; see `yomorai deploy-config --help`.');
        // A hand-made configuration becomes the values file, keeping its ids, variables and migration history.
        const derived = DeployValues.safeParse(valuesFromExisting(templateText, readFileSync(outPath, 'utf8')));
        if (!derived.success)
          throw new YomoraiError(
            'invalid_config',
            'the values of ' + outPath + ' are incomplete (' + derived.error.issues.map((i) => i.path.join('.') + ': ' + i.message).join('; ') + '); write ' + valuesPath + ' by hand.',
          );
        if (flags.check) throw new YomoraiError('invalid_config', valuesPath + ' does not exist; run `yomorai deploy-config` once to create it from ' + outPath + '.');
        const { container: _default, vars, ...rest } = derived.data;
        const values = { ...rest, ...(derived.data.container ? {} : { container: false }), ...(Object.keys(vars).length ? { vars } : {}) };
        writeFileSync(valuesPath, VALUES_HEADER + JSON.stringify(values, null, 2) + '\n', { mode: 0o600 });
        written.push(valuesPath);
        log('Wrote ' + valuesPath + ' from the values of ' + outPath + ' (ids, variables and its Durable Object migrations).');
      }

      const values = readValues(valuesPath);
      const generated = generateDeployConfig(templateText, values, { template: flags.template ?? DEFAULT_TEMPLATE, values: flags.values ?? DEFAULT_VALUES });
      for (const note of generated.notes) log(note);
      if (flags.check) {
        const current = existsSync(outPath) ? readFileSync(outPath, 'utf8') : null;
        const stale = current !== generated.text;
        const drift = current === null ? [{ status: 'fail' as const, message: outPath + ' does not exist' }] : deployConfigDrift(templateText, current);
        const failing = drift.filter((d) => d.status === 'fail');
        if (flags.json) out.json({ ok: !stale && failing.length === 0, stale, drift });
        else {
          log(stale ? outPath + ' differs from what deploy-config would write; run `yomorai deploy-config`.' : outPath + ' is up to date.');
          for (const d of drift) log(d.status.toUpperCase() + '  ' + d.message);
        }
        if (stale || failing.length > 0) throw new CliExit(EXIT.findings);
        return;
      }
      const drift = deployConfigDrift(templateText, generated.text);
      writeFileSync(outPath, generated.text);
      written.push(outPath);
      log('Wrote ' + outPath + '. Deploy with: wrangler deploy --config ' + outPath);
      for (const d of drift) log(d.status.toUpperCase() + '  ' + d.message);
      if (flags.json) out.json({ written, notes: generated.notes, drift });
      if (drift.some((d) => d.status === 'fail')) throw new CliExit(EXIT.findings);
    });
}
