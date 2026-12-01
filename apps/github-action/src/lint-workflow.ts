/**
 * Checks a GitHub Actions workflow for the patterns that let pull-request
 * code run next to secrets (DEPLOYOPS-004, threat T2).
 *
 *   tsx apps/github-action/src/lint-workflow.ts .github/workflows/yomorai.yml [more.yml ...]
 *
 * Exit code 0 when nothing was found, 1 when a workflow has a violation, 2
 * when a file cannot be read or parsed. This is a narrow check for three known
 * patterns, not a general workflow security audit.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

export type Rule =
  /** `pull_request_target` workflow whose job checks out the pull request's head while holding secrets. */
  | 'pull-request-target-head-checkout'
  /** A job that checks out the pull request's head and then installs, builds or runs it while holding secrets. */
  | 'head-code-executed-with-secrets'
  /** The Yomorai action given secrets in a `pull_request_target` workflow. */
  | 'yomorai-action-in-pull-request-target';

export interface Violation {
  rule: Rule;
  job: string;
  /** Zero-based index of the offending step in the job. */
  step: number;
  message: string;
}

export interface LintOptions {
  /** Matches the `uses:` value of the Yomorai action. */
  action?: RegExp;
}

/**
 * `owner/yomorai@ref` (the action at the repository root), `owner/yomorai/apps/github-action@ref`, or
 * `./apps/github-action` from a checkout of this repository. A bare `uses: ./` is a repository's own action.
 */
export const YOMORAI_ACTION = /(^|\/)yomorai(\/apps\/github-action)?(@|\/?$)|^\.\/apps\/github-action\/?$/i;

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObject(v) ? v : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Expressions and refs that name the pull request's head rather than the base repository's own code. */
const HEAD_REF = [
  /github\.event\.pull_request\.head\.(sha|ref|repo\b)/,
  /github\.head_ref/,
  /refs\/pull\//,
  /github\.event\.workflow_run\.head_(sha|branch|repository\b)/,
  /github\.event\.pull_request\.merge_commit_sha/,
];
/** Shell commands that fetch a pull request's head. */
const HEAD_FETCH = [
  /\bgh\s+pr\s+checkout\b/,
  /\bgit\s+(fetch|pull)\b[^\n]*\bpull\/[^\n]*\/(head|merge)\b/,
  /\bgit\s+(fetch|pull|checkout)\b[^\n]*(pull_request\.head\.|github\.head_ref|refs\/pull\/)/,
];
/** Commands that execute what is in the working tree: package scripts, builds, tests, interpreters, local scripts. */
const EXECUTES = [
  /\b(npm|pnpm|yarn|bun)\s+(install|i|ci|add|run|exec|test|build|start|dlx)\b/,
  /\b(npx|pnpx|bunx|make|bundle|pip3?|poetry|cargo|go|gradle|gradlew|mvn|dotnet|composer|rake|tox|pytest|tsx|deno)\b/,
  /\b(node|python3?|ruby|bash|sh|zsh|pwsh)\s+[^-\s]/,
  /(^|[\s;&|])\.\/[\w./-]+/m,
];

const SECRET_REFERENCE = /\bsecrets\s*(\.|\[)|\bgithub\.token\b/;

function triggers(workflow: Json): Set<string> {
  // YAML 1.1 parsers read the key `on` as boolean true; accept both spellings.
  const on = workflow.on ?? workflow['true'];
  if (typeof on === 'string') return new Set([on]);
  if (Array.isArray(on)) return new Set(on.map(str));
  return new Set(Object.keys(obj(on)));
}

const mentionsSecrets = (value: unknown): boolean => value !== undefined && SECRET_REFERENCE.test(JSON.stringify(value));

function checksOutHead(step: Json): boolean {
  const uses = str(step.uses);
  if (/^actions\/checkout@/i.test(uses)) {
    const w = obj(step.with);
    return HEAD_REF.some((re) => re.test(str(w.ref)) || re.test(str(w.repository)));
  }
  const run = str(step.run);
  return run !== '' && HEAD_FETCH.some((re) => re.test(run));
}

function executesWorkingTree(step: Json): boolean {
  const uses = str(step.uses);
  // A local action or reusable step is code from the working tree.
  if (uses.startsWith('./')) return true;
  const run = str(step.run);
  return run !== '' && EXECUTES.some((re) => re.test(run));
}

/** Check one parsed workflow. Returns every violation found, in job and step order. */
export function lintWorkflowObject(workflow: unknown, options: LintOptions = {}): Violation[] {
  const action = options.action ?? YOMORAI_ACTION;
  const root = obj(workflow);
  const on = triggers(root);
  const privileged = on.has('pull_request_target');
  const out: Violation[] = [];

  for (const [name, value] of Object.entries(obj(root.jobs))) {
    const job = obj(value);
    const steps = (Array.isArray(job.steps) ? job.steps : []).map(obj);
    // Secrets named anywhere in the job, or in the workflow's shared `env`, are within reach of every step of the job.
    const namedSecrets = mentionsSecrets(job) || mentionsSecrets(root.env);
    let headAt = -1;
    let headKeepsToken = false;

    steps.forEach((step, index) => {
      if (checksOutHead(step) && headAt < 0) {
        headAt = index;
        // actions/checkout leaves the job's token in the repository's git configuration unless told not to.
        headKeepsToken = /^actions\/checkout@/i.test(str(step.uses)) && obj(step.with)['persist-credentials'] !== false && str(obj(step.with)['persist-credentials']) !== 'false';
      }

      if (privileged && action.test(str(step.uses)) && (mentionsSecrets(step) || namedSecrets)) {
        out.push({
          rule: 'yomorai-action-in-pull-request-target',
          job: name,
          step: index,
          message: 'The Yomorai action is given secrets in a pull_request_target workflow. Trigger on pull_request instead; for forks a maintainer starts the review with `/yomorai review`.',
        });
      }
    });
    if (headAt < 0) continue;

    // In a pull_request_target workflow the token is privileged, so a checkout that keeps it counts as holding a secret.
    const holdsSecrets = namedSecrets || (privileged && headKeepsToken);
    if (!holdsSecrets) continue;

    if (privileged) {
      out.push({
        rule: 'pull-request-target-head-checkout',
        job: name,
        step: headAt,
        message: "A pull_request_target workflow checks out the pull request's head in a job that holds secrets. Code from any fork then sits next to those secrets.",
      });
    }
    const executed = steps.findIndex((step, index) => index > headAt && executesWorkingTree(step));
    if (executed >= 0) {
      out.push({
        rule: 'head-code-executed-with-secrets',
        job: name,
        step: executed,
        message: "The job checks out the pull request's head (step " + (headAt + 1) + ') and then installs, builds or runs it (step ' + (executed + 1) + ') while holding secrets.',
      });
    }
  }
  return out;
}

/** Parse and check a workflow file's text. Throws when the text is not a YAML mapping. */
export function lintWorkflow(text: string, options: LintOptions = {}): Violation[] {
  const workflow: unknown = parse(text);
  if (!isObject(workflow)) throw new Error('not a workflow: the document is not a YAML mapping');
  return lintWorkflowObject(workflow, options);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    process.stderr.write('usage: lint-workflow <workflow.yml> [...]\n');
    process.exit(2);
  }
  let found = 0;
  for (const file of files) {
    let violations: Violation[];
    try {
      violations = lintWorkflow(readFileSync(file, 'utf8'));
    } catch (cause) {
      process.stderr.write(file + ': ' + (cause instanceof Error ? cause.message : String(cause)) + '\n');
      process.exit(2);
    }
    for (const v of violations) process.stdout.write(file + ': job "' + v.job + '", step ' + (v.step + 1) + ': [' + v.rule + '] ' + v.message + '\n');
    found += violations.length;
  }
  if (found === 0) process.stdout.write('No unsafe pattern found in ' + files.length + ' workflow file(s).\n');
  process.exit(found === 0 ? 0 : 1);
}
