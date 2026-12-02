/**
 * CLASS-020: the intent linker resolved on its own, for a local review (no plan) whose repository configures
 * only a reasoning model. The linker is then the reasoning model: the CLI builds it, `doctor` prices it and
 * shows its profile, and the engine records its calls as `intent_link`, apart from the reasoning calls.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { withPlanDefaults } from '@yomorai/ai';
import { RepoConfig } from '@yomorai/schemas';
import { modelsFromConfig } from '../../apps/cli/src/local.ts';
import { runCli } from '../../apps/cli/src/program.ts';
import { BODY_WITHOUT_NOTE, NOTE, scriptedLinker, trialConfig, trialReview } from './hero-note-trial.ts';

let dir: string | null = null;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = null;
});

const REASONER = { provider: 'deepseek', model: 'customer-reasoner', fallback: { provider: 'deepseek', model: 'customer-backup' } } as const;

const withReasoner = (extra: object = {}) => RepoConfig.parse({ ...trialConfigInput(), models: { reasoning: REASONER }, ...extra });

function trialConfigInput() {
  const c = trialConfig();
  return { version: 1, environments: c.environments, routes: { framework: 'none', discover: [], include: [{ path: '/', critical: true }] }, defaultViewports: c.defaultViewports };
}

async function doctor(config: object): Promise<{ name: string; status: string; reason: string }[]> {
  dir = mkdtempSync(join(tmpdir(), 'yomorai-linker-'));
  // JSON is YAML.
  writeFileSync(join(dir, 'yomorai.config.yaml'), JSON.stringify(config));
  const out: string[] = [];
  await runCli(['doctor', '--json'], {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: () => {} },
    env: { HOME: join(dir, 'home') },
    cwd: dir,
    fetch,
    confirm: async () => true,
  });
  return (JSON.parse(out.join('')) as { checks: { name: string; status: string; reason: string }[] }).checks;
}

describe('the linker of a local review (CLASS-020)', () => {
  it('[CLASS-020] without a linker or a plan, the CLI builds the linker from the reasoning model', async () => {
    const config = withReasoner();
    expect(config.models.linker).toBeUndefined();
    const notes: string[] = [];
    const { models } = await modelsFromConfig(config, { env: { DEEPSEEK_API_KEY: 'test-key' }, fetch }, notes);
    expect(models.reasoning?.model).toBe('customer-reasoner');
    expect(models.linker?.model).toBe('customer-reasoner');
    expect(notes).toEqual([expect.stringContaining('No visual model')]);
  });

  it('[CLASS-020, BUDGET-007] doctor prices the reasoning model and its fallback as the linker, and shows the intent_link profile', async () => {
    const unpriced = await doctor({ ...trialConfigInput(), models: { reasoning: REASONER } });
    const priceOf = (name: string) => unpriced.find((c) => c.name === 'price:' + name);
    expect(priceOf('linker')).toMatchObject({ status: 'fail' });
    expect(priceOf('linker')!.reason).toContain('customer-reasoner');
    expect(priceOf('linker fallback')).toMatchObject({ status: 'fail' });
    expect(priceOf('linker fallback')!.reason).toContain('customer-backup');

    const prices = {
      date: '2026-12-01',
      browserHourUsd: 0.09,
      perfRunnerHourUsd: 0.25,
      storageGbMonthUsd: 0.015,
      models: { 'customer-reasoner': { inputPerMTok: 0.5, outputPerMTok: 1.5 }, 'customer-backup': { inputPerMTok: 0.2, outputPerMTok: 0.6 } },
    };
    const priced = await doctor({ ...trialConfigInput(), models: { reasoning: REASONER }, budgets: { prices } });
    expect(priced.filter((c) => c.name.startsWith('price:'))).toEqual([]);
    const profiles = priced.find((c) => c.name === 'model:profiles')!;
    expect(profiles.reason).toMatch(/intent_link: customer-reasoner effort [a-z]+, 512 output tokens/);
  }, 60_000);

  it('[CLASS-020] the engine records the linker calls as intent_link, apart from the reasoning calls of the same model', async () => {
    const role = withPlanDefaults(withReasoner().models, null).linker!;
    expect(role.model).toBe('customer-reasoner');
    // The trial's reasoner is `scripted-reasoner`: the linker here answers as that same model.
    const linker = scriptedLinker((_req, text) => {
      const note = [...text.matchAll(/"findingId": "(F-\d+)",\n\s*"category": "[a-z]+",\n\s*"kind": "added_element"/g)][0];
      return { links: note ? [{ findingId: note[1], intentItemId: 'I-3', quote: "Adds a short note under the hero's Start mapping", elementRef: NOTE }] : [] };
    }, 'scripted-reasoner');
    const { outcome, engine } = await trialReview({ body: BODY_WITHOUT_NOTE, linker });
    expect(outcome.status, outcome.reason).toBe('succeeded');
    const spend = await engine.store.listSpend({ reviewId: outcome.reviewId });
    const links = spend.filter((e) => e.purpose === 'intent_link');
    expect(links.length).toBe(linker.requests.length);
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((e) => e.model === 'scripted-reasoner' && e.profile?.maxOutputTokens === 512)).toBe(true);
    // The same model's reasoning calls keep their own purposes.
    expect(spend.filter((e) => e.model === 'scripted-reasoner' && e.purpose !== 'intent_link').length).toBeGreaterThan(0);
  });
});
