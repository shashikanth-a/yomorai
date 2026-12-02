/**
 * Webhook intake: signature verification first (LIFE-009), then a strict,
 * allowlisting parse into the few events the engine acts on.
 *
 * Titles, comment bodies and every other payload string are untrusted. They
 * are only ever compared against fixed patterns or carried as data; nothing
 * here evaluates them or builds a command, path or URL from them.
 *
 * https://docs.github.com/en/webhooks/webhook-events-and-payloads
 */
import { verifyWebhookSignature } from '@yomorai/security';
import type { PullRequestEvent } from '@yomorai/core';

export type CommandName = 'approve' | 'review' | 'cancel' | 'revoke';

export type WebhookEvent =
  | {
      kind: 'pull_request';
      repository: string;
      installationId: number | null;
      sender: string;
      /** Whether the pull request is open after this event. */
      open: boolean;
      event: PullRequestEvent;
    }
  | {
      kind: 'command';
      repository: string;
      installationId: number | null;
      deliveryId: string;
      prNumber: number;
      command: CommandName;
      /** 7-40 lowercase hex characters for `approve`, otherwise null. The caller resolves a prefix against the PR head (AUTHZ-006). */
      sha: string | null;
      actor: string;
      commentId: number;
    }
  | {
      /**
       * GH-006: a person edited a comment written by a bot (normally this App's consolidated comment, for example by
       * ticking its approval checkbox). Both bodies are untrusted data; the receiver decides what, if anything, changed.
       */
      kind: 'comment_edited';
      repository: string;
      installationId: number | null;
      deliveryId: string;
      prNumber: number;
      commentId: number;
      /** Who made the edit (the event's sender), never the comment's author. */
      actor: string;
      body: string;
      previousBody: string;
    }
  | {
      kind: 'check_run_action';
      repository: string;
      installationId: number | null;
      deliveryId: string;
      identifier: string;
      headSha: string;
      checkRunId: number;
      externalId: string;
      prNumbers: number[];
      actor: string;
    }
  | {
      /**
       * LIFE-019: a person pressed GitHub's own Re-run on a check run (`check_run` `rerequested`) or re-ran all
       * checks of a commit (`check_suite` `rerequested`). GitHub sends these only to the App that created the check
       * run or suite; the receiver still matches the check against its own name and external id.
       */
      kind: 'rerun_requested';
      source: 'check_run' | 'check_suite';
      repository: string;
      installationId: number | null;
      deliveryId: string;
      headSha: string;
      /** The check run's name and external id; empty for a suite. */
      checkName: string;
      externalId: string;
      prNumbers: number[];
      /** Who pressed it (the event's sender). */
      actor: string;
    }
  | {
      kind: 'deployment_status';
      repository: string;
      installationId: number | null;
      deliveryId: string;
      deploymentId: number;
      sha: string;
      environment: string;
      state: string;
      environmentUrl: string | null;
      /** The ref the deployment was made from, and the repository's default branch (AUTHZ-008). */
      ref?: string;
      defaultBranch?: string;
    }
  | {
      kind: 'installation';
      deliveryId: string;
      action: string;
      installationId: number;
      account: string;
      repositories: string[];
      /** Repositories the App lost access to (uninstalled, or removed from the installation). */
      removed?: string[];
    }
  | { kind: 'ignored'; reason: string };

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Json => (isObject(v) ? v : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) ? v : null);
const ignored = (reason: string): WebhookEvent => ({ kind: 'ignored', reason });

const FULL_SHA = /^[0-9a-f]{40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PR_ACTIONS: readonly PullRequestEvent['action'][] = ['opened', 'reopened', 'ready_for_review', 'synchronize', 'closed', 'edited', 'labeled', 'unlabeled', 'converted_to_draft'];
/** The whole first line must be the command; trailing text makes it not a command. */
const COMMAND = /^\/yomorai[ \t]+(approve|review|cancel|revoke)(?:[ \t]+([0-9a-fA-F]{7,40}))?$/;

const isBot = (user: unknown): boolean => str(obj(user).type) === 'Bot' || str(obj(user).login).endsWith('[bot]');

/**
 * Parse a comment body as a maintainer command. Only the first non-blank line
 * counts: `/yomorai approve <sha>`, `/yomorai review`, `/yomorai cancel`, `/yomorai revoke`.
 */
export function parseCommand(body: string): { command: CommandName; sha: string | null } | null {
  const line = body
    .split(/\r?\n/, 50)
    .find((l) => l.trim() !== '')
    ?.trim();
  if (!line || line.length > 100) return null;
  const m = COMMAND.exec(line);
  if (!m) return null;
  const command = m[1] as CommandName;
  const sha = m[2]?.toLowerCase() ?? null;
  // approve must name the commit; the other commands take no argument.
  if ((command === 'approve') !== (sha !== null)) return null;
  return { command, sha };
}

function parsePullRequest(deliveryId: string, p: Json, repository: string, installationId: number | null): WebhookEvent {
  const action = PR_ACTIONS.find((a) => a === p.action);
  if (!action) return ignored('pull_request_action_not_handled');
  const pr = obj(p.pull_request);
  const head = obj(pr.head);
  const base = obj(pr.base);
  const number = int(pr.number);
  const seq = Date.parse(str(pr.updated_at));
  const headSha = str(head.sha);
  const baseSha = str(base.sha);
  if (number === null || Number.isNaN(seq) || !FULL_SHA.test(headSha) || !FULL_SHA.test(baseSha) || !str(base.ref)) return ignored('malformed_payload');
  const headRepo = isObject(head.repo) ? head.repo : null;
  const baseRepo = obj(base.repo);
  // A missing head repository (deleted fork) is treated as a fork: the stricter path.
  const isFork = headRepo === null || (int(headRepo.id) !== null && int(baseRepo.id) !== null ? headRepo.id !== baseRepo.id : str(headRepo.full_name) !== str(baseRepo.full_name));
  return {
    kind: 'pull_request',
    repository,
    installationId,
    sender: str(obj(p.sender).login),
    open: str(pr.state) === 'open',
    event: {
      deliveryId,
      action,
      pr: {
        number,
        headSha,
        baseSha,
        baseRef: str(base.ref),
        author: str(obj(pr.user).login),
        ...(str(pr.title) ? { title: str(pr.title) } : {}),
        isFork,
        isDraft: pr.draft === true,
        labels: (Array.isArray(pr.labels) ? pr.labels : []).map((l) => str(obj(l).name)).filter(Boolean),
        seq,
      },
    },
  };
}

/** Upper bound on a comment body carried as data (GitHub's own limit is 65 536 characters). */
const COMMENT_BODY_LIMIT = 70_000;

/** GH-006: an edit by a person of a comment a bot wrote. Edits by bots (the App itself included) are ignored. */
function parseCommentEdit(deliveryId: string, p: Json, repository: string, installationId: number | null): WebhookEvent {
  const issue = obj(p.issue);
  const comment = obj(p.comment);
  if (!isObject(issue.pull_request)) return ignored('comment_not_on_pull_request');
  if (isBot(p.sender)) return ignored('edit_by_bot');
  if (!isBot(comment.user)) return ignored('edit_of_a_person_comment');
  const from = obj(obj(p.changes).body).from;
  if (typeof from !== 'string') return ignored('comment_body_unchanged');
  const prNumber = int(issue.number);
  const commentId = int(comment.id);
  const actor = str(obj(p.sender).login);
  const body = str(comment.body);
  if (prNumber === null || commentId === null || !actor || body.length > COMMENT_BODY_LIMIT || from.length > COMMENT_BODY_LIMIT) return ignored('malformed_payload');
  return { kind: 'comment_edited', repository, installationId, deliveryId, prNumber, commentId, actor, body, previousBody: from };
}

const pullRequestNumbers = (v: unknown): number[] => (Array.isArray(v) ? v : []).map((r) => int(obj(r).number)).filter((n): n is number => n !== null);

/** LIFE-019: GitHub's Re-run of a check run, or of every check of a commit, by a person. */
function parseRerequest(source: 'check_run' | 'check_suite', deliveryId: string, p: Json, subject: Json, repository: string, installationId: number | null): WebhookEvent {
  if (isBot(p.sender)) return ignored('rerun_by_bot');
  const headSha = str(subject.head_sha);
  const actor = str(obj(p.sender).login);
  if (!FULL_SHA.test(headSha) || !actor) return ignored('malformed_payload');
  return {
    kind: 'rerun_requested',
    source,
    repository,
    installationId,
    deliveryId,
    headSha,
    checkName: source === 'check_run' ? str(subject.name).slice(0, 100) : '',
    externalId: source === 'check_run' ? str(subject.external_id).slice(0, 200) : '',
    prNumbers: pullRequestNumbers(subject.pull_requests),
    actor,
  };
}

/** Turn a verified delivery into an event the engine understands, or `ignored` with the reason. */
export function parseWebhook(eventName: string, deliveryId: string, payload: unknown): WebhookEvent {
  if (!isObject(payload)) return ignored('malformed_payload');
  const p = payload;
  const installationId = int(obj(p.installation).id);

  if (eventName === 'installation' || eventName === 'installation_repositories') {
    const inst = obj(p.installation);
    if (installationId === null) return ignored('malformed_payload');
    const deleted = eventName === 'installation' && p.action === 'deleted';
    const listed = deleted ? [] : [p.repositories, p.repositories_added].flatMap((l) => (Array.isArray(l) ? l : []));
    const gone = (deleted ? [p.repositories] : [p.repositories_removed]).flatMap((l) => (Array.isArray(l) ? l : []));
    return {
      kind: 'installation',
      deliveryId,
      action: eventName === 'installation' ? str(p.action) : `repositories_${str(p.action)}`,
      installationId,
      account: str(obj(inst.account).login),
      repositories: listed.map((r) => str(obj(r).full_name)).filter((n) => REPOSITORY.test(n)),
      ...(gone.length ? { removed: gone.map((r) => str(obj(r).full_name)).filter((n) => REPOSITORY.test(n)) } : {}),
    };
  }

  const repository = str(obj(p.repository).full_name);
  if (!REPOSITORY.test(repository)) return ignored(eventName === 'ping' ? 'ping' : 'malformed_payload');

  switch (eventName) {
    case 'pull_request':
      return parsePullRequest(deliveryId, p, repository, installationId);

    case 'issue_comment': {
      if (p.action === 'edited') return parseCommentEdit(deliveryId, p, repository, installationId);
      if (p.action !== 'created') return ignored('comment_action_not_handled');
      const issue = obj(p.issue);
      const comment = obj(p.comment);
      if (!isObject(issue.pull_request)) return ignored('comment_not_on_pull_request');
      if (isBot(comment.user) || isBot(p.sender)) return ignored('comment_by_bot');
      const parsed = parseCommand(str(comment.body));
      if (!parsed) return ignored('not_a_command');
      const prNumber = int(issue.number);
      const commentId = int(comment.id);
      const actor = str(obj(comment.user).login);
      if (prNumber === null || commentId === null || !actor) return ignored('malformed_payload');
      return { kind: 'command', repository, installationId, deliveryId, prNumber, command: parsed.command, sha: parsed.sha, actor, commentId };
    }

    case 'check_run': {
      if (p.action === 'rerequested') return parseRerequest('check_run', deliveryId, p, obj(p.check_run), repository, installationId);
      if (p.action !== 'requested_action') return ignored('check_run_action_not_handled');
      const run = obj(p.check_run);
      const identifier = str(obj(p.requested_action).identifier);
      const checkRunId = int(run.id);
      const headSha = str(run.head_sha);
      const actor = str(obj(p.sender).login);
      if (!identifier || identifier.length > 20 || checkRunId === null || !FULL_SHA.test(headSha) || !actor) return ignored('malformed_payload');
      return {
        kind: 'check_run_action',
        repository,
        installationId,
        deliveryId,
        identifier,
        headSha,
        checkRunId,
        externalId: str(run.external_id),
        prNumbers: pullRequestNumbers(run.pull_requests),
        actor,
      };
    }

    case 'check_suite':
      if (p.action !== 'rerequested') return ignored('check_suite_action_not_handled');
      return parseRerequest('check_suite', deliveryId, p, obj(p.check_suite), repository, installationId);

    case 'deployment_status': {
      const status = obj(p.deployment_status);
      const deployment = obj(p.deployment);
      const deploymentId = int(deployment.id);
      const sha = str(deployment.sha);
      if (deploymentId === null || !FULL_SHA.test(sha) || !str(status.state)) return ignored('malformed_payload');
      return {
        kind: 'deployment_status',
        repository,
        installationId,
        deliveryId,
        deploymentId,
        sha,
        environment: str(status.environment) || str(deployment.environment),
        state: str(status.state),
        environmentUrl: str(status.environment_url) || null,
        ...(str(deployment.ref) ? { ref: str(deployment.ref) } : {}),
        ...(str(obj(p.repository).default_branch) ? { defaultBranch: str(obj(p.repository).default_branch) } : {}),
      };
    }

    default:
      return ignored('event_not_handled');
  }
}

export interface ReceiveWebhookInput {
  secret: string;
  /** The request body exactly as received; it is what the signature covers. */
  rawBody: Uint8Array | string;
  headers: Headers | Record<string, string | null | undefined>;
}

export type ReceivedWebhook = { ok: true; status: 200; eventName: string; deliveryId: string; event: WebhookEvent } | { ok: false; status: 401 | 400; reason: string };

function header(headers: ReceiveWebhookInput['headers'], name: string): string | null {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name);
  for (const [k, v] of Object.entries(headers as Record<string, string | null | undefined>)) {
    if (k.toLowerCase() === name) return v ?? null;
  }
  return null;
}

/**
 * LIFE-009: verify `X-Hub-Signature-256` over the raw body before anything
 * else. A delivery that fails is answered 401 and its body is never parsed.
 * The caller writes the audit record for a rejection.
 */
export async function receiveWebhook(input: ReceiveWebhookInput): Promise<ReceivedWebhook> {
  const verified = await verifyWebhookSignature(input.secret, input.rawBody, header(input.headers, 'x-hub-signature-256'));
  if (!verified.ok) return { ok: false, status: 401, reason: verified.reason };

  const eventName = header(input.headers, 'x-github-event');
  const deliveryId = header(input.headers, 'x-github-delivery');
  if (!eventName || !deliveryId) return { ok: false, status: 400, reason: 'missing_event_headers' };
  let payload: unknown;
  try {
    payload = JSON.parse(typeof input.rawBody === 'string' ? input.rawBody : new TextDecoder().decode(input.rawBody));
  } catch {
    return { ok: false, status: 400, reason: 'invalid_json' };
  }
  return { ok: true, status: 200, eventName, deliveryId, event: parseWebhook(eventName, deliveryId, payload) };
}
