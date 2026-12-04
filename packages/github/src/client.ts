/**
 * GitHubPort over the REST API (GH-001..004). Only the orchestrator holds one
 * of these; browser executors and model adapters never see the token (GH-003).
 *
 * Endpoints: https://docs.github.com/en/rest
 */
import { MAX_COMMIT_MESSAGES, YomoraiError, type ChangedFile, type Permission } from '@yomorai/schemas';
import type { CheckRunInput, GitHubDeploymentInfo, GitHubPort, PrComment } from '@yomorai/core';
import { DEFAULT_API_BASE_URL, DEFAULT_API_VERSION, DEFAULT_USER_AGENT } from './app-auth.ts';
import { assertNewPullRequestInput, assertRepository, bodyWithMarker, commentMarkerTag, normalizeCheckRun } from './limits.ts';

export interface GitHubClientOptions {
  /** Source of the installation token, normally `createAppAuth(...)`. */
  auth: { getToken(): Promise<string>; invalidate?(): void };
  fetch: typeof fetch;
  apiBaseUrl?: string;
  apiVersion?: string;
  userAgent?: string;
  /**
   * Identity of this App. When given, only comments made through this App are
   * treated as the consolidated comment; otherwise any bot comment carrying the marker is.
   */
  app?: { id?: number; slug?: string };
  /** Upper bound on pages followed for one listing. Default 50 (5,000 items). */
  maxPages?: number;
}

type Json = Record<string, unknown>;

interface ApiResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

interface RequestOptions {
  body?: unknown;
  accept?: string;
  /** Statuses returned to the caller instead of being thrown. */
  allow?: number[];
  /** Read the body as text instead of JSON. */
  text?: boolean;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const obj = (v: unknown): Json => (isObject(v) ? v : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const seg = (s: string | number): string => encodeURIComponent(String(s));
const pathSegs = (p: string): string => p.split('/').map(seg).join('/');

const ROLES: readonly Permission[] = ['admin', 'maintain', 'write', 'triage', 'read'];
const LEGACY: Record<string, Permission> = { admin: 'admin', write: 'write', read: 'read', none: 'none' };

function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64.replace(/\s+/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** The rel="next" target of a Link header, if any. */
export function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = /^\s*<([^>]+)>\s*;(.*)$/.exec(part);
    if (m && /(^|;)\s*rel="?next"?\s*(;|$)/.test(m[2]!)) return m[1]!;
  }
  return null;
}

function mapChangedFile(raw: unknown): ChangedFile {
  const f = obj(raw);
  const status = str(f.status);
  const mapped: ChangedFile['status'] = status === 'added' || status === 'copied' ? 'added' : status === 'removed' ? 'removed' : status === 'renamed' ? 'renamed' : 'modified';
  return {
    path: str(f.filename),
    ...(typeof f.previous_filename === 'string' ? { previousPath: f.previous_filename } : {}),
    status: mapped,
    additions: Math.trunc(num(f.additions)),
    deletions: Math.trunc(num(f.deletions)),
    ...(typeof f.patch === 'string' ? { patch: f.patch } : {}),
  };
}

export function createGitHubClient(opts: GitHubClientOptions): GitHubPort {
  const base = (opts.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
  const baseOrigin = new URL(base).origin;
  const maxPages = opts.maxPages ?? 50;

  async function request(method: string, pathOrUrl: string, o: RequestOptions = {}): Promise<ApiResponse> {
    const url = pathOrUrl.startsWith('/') ? base + pathOrUrl : pathOrUrl;
    // Pagination links come from response headers; the token is only ever sent to the API origin.
    if (new URL(url).origin !== baseOrigin) {
      throw new YomoraiError('provider_unavailable', 'GitHub returned a pagination link to another origin', { retryable: false });
    }
    const token = await opts.auth.getToken();
    const where = `${method} ${new URL(url).pathname}`;
    let res: Response;
    try {
      res = await opts.fetch(url, {
        method,
        headers: {
          accept: o.accept ?? 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': opts.apiVersion ?? DEFAULT_API_VERSION,
          'user-agent': opts.userAgent ?? DEFAULT_USER_AGENT,
          ...(o.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
        redirect: 'manual',
      });
    } catch {
      throw new YomoraiError('provider_unavailable', `GitHub could not be reached (${where})`, { retryable: true });
    }
    const status = res.status;
    if (status >= 200 && status < 300) {
      if (status === 204) return { status, headers: res.headers, body: null };
      const body = o.text ? await res.text() : await res.json().catch(() => null);
      return { status, headers: res.headers, body };
    }
    if (o.allow?.includes(status)) return { status, headers: res.headers, body: await res.json().catch(() => null) };

    const message = str(obj(await res.json().catch(() => null)).message).slice(0, 300);
    const retryAfter = Number(res.headers.get('retry-after'));
    const details: Record<string, unknown> = { status, ...(message ? { githubMessage: message } : {}) };
    if (Number.isFinite(retryAfter) && retryAfter > 0) details.retryAfterSeconds = retryAfter;
    // Primary limit: 403/429 with x-ratelimit-remaining 0. Secondary limit: 403/429 with retry-after or a "rate limit" message.
    // https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
    const rateLimited = status === 429 || (status === 403 && (res.headers.has('retry-after') || res.headers.get('x-ratelimit-remaining') === '0' || /rate limit|abuse detection/i.test(message)));
    if (rateLimited) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      if (Number.isFinite(reset) && reset > 0) details.rateLimitResetEpochSeconds = reset;
      throw new YomoraiError('provider_unavailable', `GitHub rate limit reached (${where})`, { retryable: true, details });
    }
    if (status >= 500) throw new YomoraiError('provider_unavailable', `GitHub answered ${status} (${where})`, { retryable: true, details });
    if (status === 401) {
      opts.auth.invalidate?.();
      throw new YomoraiError('not_authorized', `GitHub rejected the credentials (${where})`, { details });
    }
    if (status === 403) throw new YomoraiError('not_authorized', `GitHub denied access (${where})`, { details });
    if (status === 404) throw new YomoraiError('not_found', `Not found on GitHub (${where})`, { details });
    if (status >= 300 && status < 400) throw new YomoraiError('provider_unavailable', `GitHub answered with a redirect (${where})`, { details });
    throw new YomoraiError('invalid_input', `GitHub rejected the request with ${status} (${where})`, { details });
  }

  /** Follow Link rel="next" until the listing ends. `pick` extracts the items when the body is an envelope. */
  async function paginate(path: string, pick: (body: unknown) => unknown[] = arr): Promise<unknown[]> {
    const out: unknown[] = [];
    let url: string | null = path + (path.includes('?') ? '&' : '?') + 'per_page=100';
    for (let page = 0; url; page++) {
      if (page >= maxPages) {
        throw new YomoraiError('provider_unavailable', `GitHub listing exceeds ${maxPages} pages (${path.split('?')[0]})`, { retryable: false });
      }
      const res: ApiResponse = await request('GET', url);
      out.push(...pick(res.body));
      url = nextLink(res.headers.get('link'));
    }
    return out;
  }

  const repoPath = (repository: string) => `/repos/${assertRepository(repository)}`;

  async function listChangedFiles(repository: string, prNumber: number): Promise<ChangedFile[]> {
    return (await paginate(`${repoPath(repository)}/pulls/${seg(prNumber)}/files`)).map(mapChangedFile);
  }

  /**
   * CLASS-023: the first page of the pull request's commit messages, each clipped. Best effort: when GitHub
   * cannot list them the gate reads the title, description and labels alone.
   */
  async function commitMessages(repository: string, prNumber: number): Promise<string[] | undefined> {
    try {
      const res = await request('GET', `${repoPath(repository)}/pulls/${seg(prNumber)}/commits?per_page=${MAX_COMMIT_MESSAGES}`);
      return arr(res.body)
        .map((c) => str(obj(obj(c).commit).message).slice(0, 2000))
        .filter(Boolean)
        .slice(0, MAX_COMMIT_MESSAGES);
    } catch {
      return undefined;
    }
  }

  async function rawComments(repository: string, prNumber: number): Promise<Json[]> {
    return (await paginate(`${repoPath(repository)}/issues/${seg(prNumber)}/comments`)).map(obj);
  }

  const isOwnComment = (c: Json): boolean => {
    if (str(obj(c.user).type) !== 'Bot') return false;
    const via = obj(c.performed_via_github_app);
    if (opts.app?.id !== undefined && via.id !== opts.app.id) return false;
    if (opts.app?.slug !== undefined && str(via.slug) !== opts.app.slug && str(obj(c.user).login) !== `${opts.app.slug}[bot]`) return false;
    return true;
  };

  /** DEPLOYOPS-011: the latest status of one deployment (one request), or null when it has none. */
  async function latestDeploymentStatus(repository: string, deploymentId: number): Promise<GitHubDeploymentInfo['statuses'][number] | null> {
    const s = arr((await request('GET', `${repoPath(repository)}/deployments/${seg(deploymentId)}/statuses?per_page=1`)).body).map(obj)[0];
    return s ? { state: str(s.state), environmentUrl: str(s.environment_url) || null, createdAt: str(s.created_at) } : null;
  }

  return {
    async getPullRequest(repository, prNumber) {
      const [res, files, commits] = await Promise.all([request('GET', `${repoPath(repository)}/pulls/${seg(prNumber)}`), listChangedFiles(repository, prNumber), commitMessages(repository, prNumber)]);
      const pr = obj(res.body);
      const head = obj(pr.head);
      const baseRef = obj(pr.base);
      const headRepo = isObject(head.repo) ? head.repo : null;
      const baseRepo = obj(baseRef.repo);
      return {
        repository,
        number: num(pr.number, prNumber),
        title: str(pr.title),
        body: str(pr.body),
        labels: arr(pr.labels)
          .map((l) => str(obj(l).name))
          .filter(Boolean),
        author: str(obj(pr.user).login),
        baseRef: str(baseRef.ref),
        baseSha: str(baseRef.sha),
        headSha: str(head.sha),
        // A deleted head repository can only have been a fork.
        isFork: headRepo === null || (headRepo.id !== undefined ? headRepo.id !== baseRepo.id : str(headRepo.full_name) !== str(baseRepo.full_name)),
        isDraft: pr.draft === true,
        files,
        ...(commits ? { commitMessages: commits } : {}),
        updatedAtMs: Date.parse(str(pr.updated_at)) || 0,
        open: str(pr.state) === 'open',
      };
    },

    listChangedFiles,

    async getPermission(repository, user) {
      // https://docs.github.com/en/rest/collaborators/collaborators#get-repository-permissions-for-a-user
      const res = await request('GET', `${repoPath(repository)}/collaborators/${seg(user)}/permission`, { allow: [404] });
      if (res.status === 404) return 'none';
      const body = obj(res.body);
      // role_name carries maintain and triage; the legacy field reports them as write and read.
      // A custom role name is not rounded up: its legacy base permission is used (AUTHZ-004).
      const role = ROLES.find((r) => r === str(body.role_name));
      return role ?? LEGACY[str(body.permission)] ?? 'none';
    },

    async getRepository(repository) {
      const r = obj((await request('GET', repoPath(repository))).body);
      return { defaultBranch: str(r.default_branch), isOrgRepo: str(obj(r.owner).type) === 'Organization', private: r.private === true, homepage: str(r.homepage) || null };
    },

    async getFile(repository, path, ref) {
      const url = `${repoPath(repository)}/contents/${pathSegs(path)}?ref=${seg(ref)}`;
      const res = await request('GET', url, { allow: [404] });
      if (res.status === 404 || !isObject(res.body) || res.body.type !== 'file') return null;
      const content = str(res.body.content);
      if (res.body.encoding === 'base64' && (content || num(res.body.size) === 0)) return decodeBase64Utf8(content);
      // Files over 1 MB come back with an empty `content`; the raw media type returns them directly.
      const raw = await request('GET', url, { accept: 'application/vnd.github.raw+json', text: true, allow: [404] });
      return raw.status === 404 ? null : str(raw.body);
    },

    async listFiles(repository, ref) {
      const tree = obj((await request('GET', `${repoPath(repository)}/git/trees/${seg(ref)}?recursive=1`)).body);
      if (tree.truncated === true) {
        throw new YomoraiError('provider_unavailable', 'GitHub truncated the recursive tree; the file list would be incomplete', {
          retryable: false,
          details: { reason: 'tree_truncated' },
        });
      }
      return arr(tree.tree)
        .map(obj)
        .filter((e) => e.type === 'blob')
        .map((e) => str(e.path));
    },

    async listDeployments(repository, sha) {
      const deployments = (await paginate(`${repoPath(repository)}/deployments?sha=${seg(sha)}`)).map(obj);
      const out: GitHubDeploymentInfo[] = [];
      for (const d of deployments) {
        const statuses = (await paginate(`${repoPath(repository)}/deployments/${seg(num(d.id))}/statuses`)).map(obj);
        out.push({
          id: num(d.id),
          sha: str(d.sha),
          environment: str(d.environment),
          createdAt: str(d.created_at),
          statuses: statuses.map((s) => ({ state: str(s.state), environmentUrl: str(s.environment_url) || null, createdAt: str(s.created_at) })),
        });
      }
      return out;
    },

    async listRecentDeployments(repository, limit, options = {}) {
      const count = Math.max(1, Math.min(100, Math.floor(limit)));
      // One page, no pagination: only the newest deployments matter, and each costs one more request.
      const deployments = arr((await request('GET', `${repoPath(repository)}/deployments?per_page=${count}`)).body)
        .map(obj)
        .slice(0, count);
      const out: GitHubDeploymentInfo[] = [];
      for (const d of deployments) {
        const latest = options.statuses === false ? null : await latestDeploymentStatus(repository, num(d.id));
        out.push({ id: num(d.id), sha: str(d.sha), environment: str(d.environment), createdAt: str(d.created_at), statuses: latest ? [latest] : [] });
      }
      return out;
    },

    latestDeploymentStatus,

    async listComments(repository, prNumber) {
      return (await rawComments(repository, prNumber)).map((c): PrComment => {
        const user = obj(c.user);
        return { id: num(c.id), author: str(user.login, 'ghost'), authorIsBot: str(user.type) === 'Bot', body: str(c.body), createdAt: str(c.created_at) };
      });
    },

    async upsertCheckRun(input: CheckRunInput) {
      const normalized = normalizeCheckRun(input);
      const repo = repoPath(input.repository);
      const payload: Json = {
        name: input.name,
        status: input.status,
        external_id: input.externalId,
        ...(input.conclusion ? { conclusion: input.conclusion } : {}),
        ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
        output: { title: input.title, summary: normalized.summary, ...(normalized.text === undefined ? {} : { text: normalized.text }) },
        actions: normalized.actions,
      };
      const existing = (await paginate(`${repo}/commits/${seg(input.headSha)}/check-runs?check_name=${seg(input.name)}&filter=all`, (body) => arr(obj(body).check_runs)))
        .map(obj)
        .find((c) => c.external_id === input.externalId && typeof c.id === 'number');
      if (existing) {
        await request('PATCH', `${repo}/check-runs/${seg(num(existing.id))}`, { body: payload });
        return num(existing.id);
      }
      const created = obj((await request('POST', `${repo}/check-runs`, { body: { ...payload, head_sha: input.headSha } })).body);
      return num(created.id);
    },

    async ownCommentId(repository, prNumber, marker) {
      const tag = commentMarkerTag(marker);
      const own = (await rawComments(repository, prNumber)).find((c) => isOwnComment(c) && str(c.body).includes(tag));
      return own ? num(own.id) : null;
    },

    async upsertComment(repository, prNumber, marker, body) {
      const tag = commentMarkerTag(marker);
      const published = bodyWithMarker(body, marker);
      const repo = repoPath(repository);
      const existing = (await rawComments(repository, prNumber)).find((c) => isOwnComment(c) && str(c.body).includes(tag));
      if (existing) {
        await request('PATCH', `${repo}/issues/comments/${seg(num(existing.id))}`, { body: { body: published } });
        return num(existing.id);
      }
      const created = obj((await request('POST', `${repo}/issues/${seg(prNumber)}/comments`, { body: { body: published } })).body);
      return num(created.id);
    },

    async openPullRequestWithFiles(input) {
      assertNewPullRequestInput(input);
      const repo = repoPath(input.repository);
      // TESTGEN-004: the target branch must not exist, and no existing ref is ever updated (there is no PATCH of a ref here).
      const taken = await request('GET', `${repo}/git/ref/heads/${pathSegs(input.newBranch)}`, { allow: [404] });
      if (taken.status !== 404) {
        throw new YomoraiError('invalid_input', 'the branch already exists; files are only ever added on a new branch', { details: { branch: input.newBranch } });
      }
      const baseRef = obj((await request('GET', `${repo}/git/ref/heads/${pathSegs(input.baseBranch)}`)).body);
      const baseSha = str(obj(baseRef.object).sha);
      const baseCommit = obj((await request('GET', `${repo}/git/commits/${seg(baseSha)}`)).body);
      const entries: Json[] = [];
      for (const file of input.files) {
        const blob = obj((await request('POST', `${repo}/git/blobs`, { body: { content: file.content, encoding: 'utf-8' } })).body);
        entries.push({ path: file.path, mode: '100644', type: 'blob', sha: str(blob.sha) });
      }
      const tree = obj((await request('POST', `${repo}/git/trees`, { body: { base_tree: str(obj(baseCommit.tree).sha), tree: entries } })).body);
      const commit = obj((await request('POST', `${repo}/git/commits`, { body: { message: input.title, tree: str(tree.sha), parents: [baseSha] } })).body);
      // Creating a ref fails with 422 if another writer created the branch in the meantime.
      const ref = await request('POST', `${repo}/git/refs`, { body: { ref: `refs/heads/${input.newBranch}`, sha: str(commit.sha) }, allow: [422] });
      if (ref.status === 422) {
        throw new YomoraiError('invalid_input', 'the branch already exists; files are only ever added on a new branch', { details: { branch: input.newBranch } });
      }
      const pr = obj((await request('POST', `${repo}/pulls`, { body: { title: input.title, body: input.body, head: input.newBranch, base: input.baseBranch } })).body);
      return { number: num(pr.number), url: str(pr.html_url) };
    },
  };
}
