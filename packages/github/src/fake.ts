/**
 * An in-memory GitHub for tests in other packages. It applies the same input
 * rules as the REST client (limits, marker, new-branch-only) so a test that
 * passes against it does not rely on behaviour GitHub would refuse.
 */
import { YomoraiError, type ChangedFile, type Permission, type PullRequestInfo } from '@yomorai/schemas';
import type { CheckRunInput, GitHubDeploymentInfo, GitHubPort, PrComment } from '@yomorai/core';
import { assertNewPullRequestInput, bodyWithMarker, commentMarkerTag, normalizeCheckRun, type NewPullRequestInput } from './limits.ts';

export interface FakePullRequest extends PullRequestInfo {
  updatedAtMs: number;
  open: boolean;
}

export interface RecordedCheckRun extends CheckRunInput {
  id: number;
  /** Every state this check run went through, oldest first. */
  history: CheckRunInput[];
}

export interface FakeRepository {
  defaultBranch: string;
  isOrgRepo: boolean;
  private: boolean;
  homepage?: string | null;
}

export interface OpenedPullRequest extends NewPullRequestInput {
  number: number;
  url: string;
}

export class FakeGitHub implements GitHubPort {
  /** Login of the App's bot user. */
  botLogin = 'yomorai[bot]';
  /** When set, every call rejects with this error (to exercise retry paths). */
  failWith: YomoraiError | null = null;
  /** Method names in call order. */
  readonly calls: string[] = [];
  readonly checkRuns: RecordedCheckRun[] = [];
  readonly openedPullRequests: OpenedPullRequest[] = [];

  private readonly prs = new Map<string, FakePullRequest>();
  private readonly repos = new Map<string, FakeRepository>();
  private readonly permissions = new Map<string, Permission>();
  private readonly files = new Map<string, Map<string, string>>();
  private readonly deployments = new Map<string, GitHubDeploymentInfo[]>();
  private readonly comments = new Map<string, PrComment[]>();
  private readonly branches = new Map<string, Set<string>>();
  private nextId = 1000;
  private now = Date.UTC(2026, 10, 30, 10, 0, 0);

  private enter(method: string): void {
    this.calls.push(method);
    if (this.failWith) throw this.failWith;
  }

  private stamp(): string {
    this.now += 1000;
    return new Date(this.now).toISOString();
  }

  /* ---------------------------------------------------------------- setup */

  setRepository(repository: string, repo: Partial<FakeRepository> = {}): this {
    this.repos.set(repository, { defaultBranch: 'main', isOrgRepo: true, private: false, ...repo });
    return this;
  }

  setPullRequest(pr: Partial<FakePullRequest> & Pick<PullRequestInfo, 'repository' | 'number' | 'headSha' | 'baseSha'>): this {
    this.prs.set(`${pr.repository}#${pr.number}`, {
      title: '',
      body: '',
      labels: [],
      author: 'dev-ada',
      baseRef: 'main',
      isFork: false,
      isDraft: false,
      files: [],
      updatedAtMs: this.now,
      open: true,
      ...pr,
    });
    this.addBranch(pr.repository, pr.baseRef ?? 'main');
    return this;
  }

  setPermission(repository: string, user: string, permission: Permission): this {
    this.permissions.set(`${repository}:${user.toLowerCase()}`, permission);
    return this;
  }

  /** Replace the files visible at a ref (branch name or commit SHA). */
  setFiles(repository: string, ref: string, files: Record<string, string>): this {
    this.files.set(`${repository}@${ref}`, new Map(Object.entries(files)));
    return this;
  }

  addBranch(repository: string, branch: string): this {
    const set = this.branches.get(repository) ?? new Set<string>();
    set.add(branch);
    this.branches.set(repository, set);
    return this;
  }

  addDeployment(repository: string, deployment: Partial<GitHubDeploymentInfo> & Pick<GitHubDeploymentInfo, 'sha'>): GitHubDeploymentInfo {
    const full: GitHubDeploymentInfo = { id: this.nextId++, environment: 'Preview', createdAt: this.stamp(), statuses: [], ...deployment };
    this.deployments.set(repository, [...(this.deployments.get(repository) ?? []), full]);
    return full;
  }

  addDeploymentStatus(repository: string, deploymentId: number, state: string, environmentUrl: string | null = null): this {
    const d = (this.deployments.get(repository) ?? []).find((x) => x.id === deploymentId);
    if (!d) throw new Error(`no deployment ${deploymentId}`);
    d.statuses.push({ state, environmentUrl, createdAt: this.stamp() });
    return this;
  }

  addComment(repository: string, prNumber: number, comment: Partial<PrComment> & Pick<PrComment, 'body'>): PrComment {
    const full: PrComment = { id: this.nextId++, author: 'dev-ada', authorIsBot: false, createdAt: this.stamp(), ...comment };
    const key = `${repository}#${prNumber}`;
    this.comments.set(key, [...(this.comments.get(key) ?? []), full]);
    return full;
  }

  /** Comments on a pull request as currently stored (including the ones published through the port). */
  commentsOn(repository: string, prNumber: number): PrComment[] {
    return [...(this.comments.get(`${repository}#${prNumber}`) ?? [])];
  }

  branchesOf(repository: string): string[] {
    return [...(this.branches.get(repository) ?? [])];
  }

  /* ----------------------------------------------------------------- port */

  async getPullRequest(repository: string, prNumber: number): Promise<FakePullRequest> {
    this.enter('getPullRequest');
    const pr = this.prs.get(`${repository}#${prNumber}`);
    if (!pr) throw new YomoraiError('not_found', `pull request ${repository}#${prNumber} not found`);
    return structuredClone(pr);
  }

  async listChangedFiles(repository: string, prNumber: number): Promise<ChangedFile[]> {
    this.enter('listChangedFiles');
    const pr = this.prs.get(`${repository}#${prNumber}`);
    if (!pr) throw new YomoraiError('not_found', `pull request ${repository}#${prNumber} not found`);
    return structuredClone(pr.files);
  }

  async getPermission(repository: string, user: string): Promise<Permission> {
    this.enter('getPermission');
    return this.permissions.get(`${repository}:${user.toLowerCase()}`) ?? 'none';
  }

  async getRepository(repository: string): Promise<FakeRepository> {
    this.enter('getRepository');
    return { ...(this.repos.get(repository) ?? { defaultBranch: 'main', isOrgRepo: true, private: false }) };
  }

  async getFile(repository: string, path: string, ref: string): Promise<string | null> {
    this.enter('getFile');
    return this.files.get(`${repository}@${ref}`)?.get(path) ?? null;
  }

  async listFiles(repository: string, ref: string): Promise<string[]> {
    this.enter('listFiles');
    return [...(this.files.get(`${repository}@${ref}`)?.keys() ?? [])].sort();
  }

  async listDeployments(repository: string, sha: string): Promise<GitHubDeploymentInfo[]> {
    this.enter('listDeployments');
    return structuredClone((this.deployments.get(repository) ?? []).filter((d) => d.sha === sha));
  }

  async listRecentDeployments(repository: string, limit: number, options: { statuses?: boolean } = {}): Promise<GitHubDeploymentInfo[]> {
    this.enter('listRecentDeployments');
    const newest = [...(this.deployments.get(repository) ?? [])].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : b.id - a.id));
    return structuredClone(newest.slice(0, Math.max(0, limit)).map((d) => ({ ...d, statuses: options.statuses === false ? [] : d.statuses.slice(-1) })));
  }

  async latestDeploymentStatus(repository: string, deploymentId: number): Promise<GitHubDeploymentInfo['statuses'][number] | null> {
    this.enter('latestDeploymentStatus');
    const d = (this.deployments.get(repository) ?? []).find((x) => x.id === deploymentId);
    return d?.statuses.at(-1) ? structuredClone(d.statuses.at(-1)!) : null;
  }

  async listComments(repository: string, prNumber: number): Promise<PrComment[]> {
    this.enter('listComments');
    return structuredClone(this.comments.get(`${repository}#${prNumber}`) ?? []);
  }

  async upsertCheckRun(input: CheckRunInput): Promise<number> {
    this.enter('upsertCheckRun');
    const n = normalizeCheckRun(input);
    const stored: CheckRunInput = { ...input, summary: n.summary, ...(n.text === undefined ? {} : { text: n.text }), actions: n.actions };
    const existing = this.checkRuns.find((c) => c.repository === input.repository && c.headSha === input.headSha && c.name === input.name && c.externalId === input.externalId);
    if (existing) {
      Object.assign(existing, stored, { history: [...existing.history, stored] });
      return existing.id;
    }
    const id = this.nextId++;
    this.checkRuns.push({ ...stored, id, history: [stored] });
    return id;
  }

  async ownCommentId(repository: string, prNumber: number, marker: string): Promise<number | null> {
    this.enter('ownCommentId');
    const tag = commentMarkerTag(marker);
    const own = (this.comments.get(`${repository}#${prNumber}`) ?? []).find((c) => c.authorIsBot && c.author === this.botLogin && c.body.includes(tag));
    return own ? own.id : null;
  }

  async upsertComment(repository: string, prNumber: number, marker: string, body: string): Promise<number> {
    this.enter('upsertComment');
    const tag = commentMarkerTag(marker);
    const published = bodyWithMarker(body, marker);
    const key = `${repository}#${prNumber}`;
    const list = this.comments.get(key) ?? [];
    const existing = list.find((c) => c.authorIsBot && c.author === this.botLogin && c.body.includes(tag));
    if (existing) {
      existing.body = published;
      return existing.id;
    }
    const created: PrComment = { id: this.nextId++, author: this.botLogin, authorIsBot: true, body: published, createdAt: this.stamp() };
    this.comments.set(key, [...list, created]);
    return created.id;
  }

  async openPullRequestWithFiles(input: NewPullRequestInput): Promise<{ number: number; url: string }> {
    this.enter('openPullRequestWithFiles');
    assertNewPullRequestInput(input);
    const branches = this.branches.get(input.repository) ?? new Set<string>();
    if (branches.has(input.newBranch)) {
      throw new YomoraiError('invalid_input', 'the branch already exists; files are only ever added on a new branch', { details: { branch: input.newBranch } });
    }
    this.addBranch(input.repository, input.newBranch);
    const baseFiles = this.files.get(`${input.repository}@${input.baseBranch}`) ?? new Map<string, string>();
    this.files.set(`${input.repository}@${input.newBranch}`, new Map([...baseFiles, ...input.files.map((f) => [f.path, f.content] as const)]));
    const number = this.nextId++;
    const opened: OpenedPullRequest = { ...structuredClone(input), number, url: `https://github.com/${input.repository}/pull/${number}` };
    this.openedPullRequests.push(opened);
    return { number, url: opened.url };
  }
}
