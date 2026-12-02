import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { LocalSource, RepositoryName } from '@yomorai/schemas';
import type { Io } from './io.ts';
import { readProject } from './project.ts';

/**
 * CLI-010: what a local review is named after, read from git in the working directory: the repository from
 * the `origin` remote (`owner/name`), the branch, and the head commit's author and subject. Git runs with fixed
 * arguments and no shell; when git, a remote, a branch or a commit is missing, that part is null and the
 * repository falls back to the directory's name.
 */

/** Runs `git` with fixed arguments; resolves null when git is missing, fails or says nothing. */
export type GitRunner = (args: string[], cwd: string) => Promise<string | null>;

export const execGit: GitRunner = (args, cwd) =>
  new Promise((resolve) => {
    execFile(
      'git',
      args,
      // No prompts, no pager, no configured editor: these commands only read.
      { cwd, timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' } },
      (error, stdout) => resolve(error ? null : stdout.trim() || null),
    );
  });

export interface GitInfo {
  /** `owner/name`; from the remote, or `local/<directory>` without one. */
  repository: string;
  repositoryFrom: 'remote' | 'directory';
  branch: string | null;
  author: string | null;
  subject: string | null;
}

const SEGMENT = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * `owner/name` from a remote URL: https, http, ssh, git and scp-like (`git@host:owner/name.git`) forms, on
 * GitHub or another host (the last two path segments). Credentials in the URL are never kept. A local path
 * is not a repository name: null.
 */
export function repositoryFromRemote(remote: string): string | null {
  const value = remote.trim();
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(value);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:', 'ssh+git:'].includes(url.protocol) || !url.hostname) return null;
    path = url.pathname;
  } else if (scp && !/^[A-Za-z]$/.test(scp[1]!)) {
    // `host:path`; a single letter before the colon is a Windows drive, not a host.
    path = scp[2]!;
  } else {
    return null;
  }
  const parts = path
    .replace(/\/+$/, '')
    .split('/')
    .filter((p) => p !== '');
  if (parts.length < 2) return null;
  const owner = parts[parts.length - 2]!;
  const name = parts[parts.length - 1]!.replace(/\.git$/i, '');
  const repository = owner + '/' + name;
  return SEGMENT.test(owner) && SEGMENT.test(name) && name !== '.' && name !== '..' && owner !== '.' && owner !== '..' && RepositoryName.safeParse(repository).success ? repository : null;
}

/** `local/<directory>`, with characters outside a repository name replaced. */
export function repositoryFromDirectory(dir: string): string {
  const name = basename(dir)
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^[.-]+|-+$/g, '')
    .slice(0, 100);
  return 'local/' + (name || 'review');
}

const clip = (value: string | null, max: number): string | null => {
  if (value === null) return null;
  // One line, no control characters: these are shown in the dashboard and reports.
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return line ? line.slice(0, max) : null;
};

export async function readGit(cwd: string, git: GitRunner = execGit): Promise<GitInfo> {
  const [originUrl, remotes, top, branch, head] = await Promise.all([
    git(['remote', 'get-url', 'origin'], cwd),
    git(['remote'], cwd),
    git(['rev-parse', '--show-toplevel'], cwd),
    // Fails on a detached HEAD: there is no branch then.
    git(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd),
    // Fails before the first commit.
    git(['log', '-1', '--no-show-signature', '--format=%an%x00%s'], cwd),
  ]);
  // Without `origin`, the only remote, when there is exactly one.
  const others = (remotes ?? '').split('\n').filter(Boolean);
  const url = originUrl ?? (others.length === 1 ? await git(['remote', 'get-url', others[0]!], cwd) : null);
  const fromRemote = url ? repositoryFromRemote(url) : null;
  const [author, subject] = head ? head.split('\u0000') : [null, null];
  const source = LocalSource.parse({ branch: clip(branch, 255), subject: clip(subject ?? null, 500) });
  return {
    repository: fromRemote ?? repositoryFromDirectory(top ?? cwd),
    repositoryFrom: fromRemote ? 'remote' : 'directory',
    branch: source.branch,
    author: clip(author ?? null, 200),
    subject: source.subject,
  };
}

/**
 * The repository local commands work on: the linked project's (`.yomorai/project.json`), else the one git
 * names. `local/review`, used before CLI-010, is only read, never written.
 */
export async function localRepository(io: Pick<Io, 'cwd'>, git: GitRunner = execGit): Promise<string> {
  return readProject(io).repository ?? (await readGit(io.cwd, git)).repository;
}
