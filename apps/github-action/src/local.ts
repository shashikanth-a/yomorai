/**
 * Local mode (DEPLOYOPS-004): run `yomorai review` on the runner against two
 * URLs that are already deployed. The review opens those URLs in a browser and
 * compares them. It never checks out, installs, builds or runs the pull
 * request's code; the only repository content it uses is the configuration
 * file, which the action fetches from the default branch.
 */
import { deploymentUrl, error, InputError, notice, repositoryOf, warning, type ActionIo, type ActionResult, type Inputs } from './io.ts';

export interface CliRun {
  /** Exit code of the CLI (apps/cli README): 0 clean, 1 findings, 2 configuration or input error, 3 incomplete. */
  code: number;
  stdout: string;
}

export type CliRunner = (args: string[]) => Promise<CliRun>;

/** The arguments of `yomorai review` for these inputs. */
export function reviewArguments(io: ActionIo, inputs: Inputs): string[] {
  if (!inputs.productionUrl || !inputs.previewUrl) throw new InputError('Local mode needs the "production-url" and "preview-url" inputs: two deployed URLs to compare.');
  const args = ['review', '--production', deploymentUrl(inputs.productionUrl, 'production-url'), '--preview', deploymentUrl(inputs.previewUrl, 'preview-url'), '--json'];
  if (inputs.categories) args.push('--categories', inputs.categories);
  if (inputs.routes) args.push('--routes', inputs.routes);
  if (inputs.viewports) args.push('--viewports', inputs.viewports);
  if (inputs.configFile) args.push('--config', inputs.configFile);
  if (!inputs.models) args.push('--no-models');
  // With a token the CLI reads the pull request's title, description and diff from the API, as data.
  if (inputs.prNumber !== null && io.env.GITHUB_TOKEN) args.push('--pr', String(inputs.prNumber), '--repo', repositoryOf(io));
  return args;
}

interface ReviewJson {
  reviewId?: unknown;
  status?: unknown;
  conclusion?: unknown;
  failedStage?: unknown;
  errorCode?: unknown;
  partial?: unknown;
  partialReasons?: unknown;
  failOn?: unknown;
  findings?: unknown;
  failingFindingIds?: unknown;
  error?: { code?: unknown; message?: unknown };
}

/** A sentence from the CLI's JSON, safe for a workflow log: one line, no workflow command (`::`), bounded. */
const sentence = (v: unknown): string =>
  typeof v === 'string'
    ? v
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/::/g, ': :')
        .slice(0, 200)
    : '';

const word = (v: unknown, fallback: string): string => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(v) ? v : fallback);

function parse(stdout: string): ReviewJson {
  try {
    const value: unknown = JSON.parse(stdout);
    return value !== null && typeof value === 'object' ? (value as ReviewJson) : {};
  } catch {
    return {};
  }
}

/** Counts by classification. Finding texts come from reviewed pages and are deliberately not repeated here. */
function counts(findings: unknown): string {
  if (!Array.isArray(findings) || findings.length === 0) return 'no findings';
  const by = new Map<string, number>();
  for (const f of findings) {
    const c = word((f as { classification?: unknown } | null)?.classification, 'unknown');
    by.set(c, (by.get(c) ?? 0) + 1);
  }
  return [...by].map(([c, n]) => n + ' ' + c).join(', ');
}

/** Turn the CLI's exit code and JSON document into the step's result, according to `fail-on`. */
export function interpret(run: CliRun, inputs: Pick<Inputs, 'failOn'>): ActionResult {
  const json = parse(run.stdout);
  const reviewId = word(json.reviewId, '');
  const id = reviewId ? 'Review ' + reviewId : 'The review';
  switch (run.code) {
    case 0:
      return {
        exitCode: 0,
        outputs: { 'review-id': reviewId, conclusion: word(json.conclusion, 'success') },
        message:
          id +
          ' completed with no regression or unintended change at or above `' +
          word(json.failOn, 'high') +
          '` (' +
          counts(json.findings) +
          ')' +
          (json.partial === true ? '; it is partial, so this is not a clean bill of health.' : '.'),
      };
    case 1: {
      const failing = Array.isArray(json.failingFindingIds) ? json.failingFindingIds.length : 0;
      return {
        exitCode: inputs.failOn === 'never' ? 0 : 1,
        outputs: { 'review-id': reviewId, conclusion: 'failure' },
        message: id + ' found ' + failing + ' regression(s) or unintended change(s) at or above `' + word(json.failOn, 'high') + '` (' + counts(json.findings) + ').',
      };
    }
    case 3:
      // CLI-007: the review finished but compared nothing in both environments; say why instead of "did not finish".
      if (json.status === 'succeeded')
        return {
          exitCode: inputs.failOn === 'incomplete' ? 1 : 0,
          outputs: { 'review-id': reviewId, conclusion: 'incomplete' },
          message:
            id +
            ' compared no page in both environments, so no conclusion can be drawn from it' +
            (Array.isArray(json.partialReasons) && json.partialReasons.length ? ': ' + json.partialReasons.map(sentence).filter(Boolean).slice(0, 5).join('; ') : '') +
            '. The report lists why each page was not compared.',
        };
      return {
        exitCode: inputs.failOn === 'incomplete' ? 1 : 0,
        outputs: { 'review-id': reviewId, conclusion: 'incomplete' },
        message:
          id +
          ' did not finish (' +
          word(json.status, 'incomplete') +
          (json.failedStage ? ' at stage ' + word(json.failedStage, 'unknown') : '') +
          (json.errorCode ? ', ' + word(json.errorCode, 'error') : '') +
          '). No conclusion can be drawn from it.',
      };
    default:
      // 2 is a configuration or input error; anything else is unexpected. Neither is a review result, so `fail-on` does not apply.
      return {
        exitCode: 1,
        outputs: { 'review-id': reviewId, conclusion: 'error' },
        message: 'The review could not run (exit code ' + run.code + (json.error?.code ? ', ' + word(json.error.code, 'error') : '') + '). See the log above for the reason.',
      };
  }
}

export async function local(io: ActionIo, inputs: Inputs, runCli: CliRunner): Promise<ActionResult> {
  const args = reviewArguments(io, inputs);
  if (!inputs.configFile) notice(io, 'No configuration file was found on the default branch; the review uses the built-in minimal configuration.');
  const result = interpret(await runCli(args), inputs);
  if (result.exitCode !== 0) error(io, result.message);
  else if (result.outputs.conclusion === 'failure' || result.outputs.conclusion === 'incomplete') warning(io, result.message);
  else notice(io, result.message);
  return result;
}
