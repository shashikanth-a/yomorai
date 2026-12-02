import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CommandRunner, Io } from './io.ts';

/**
 * Runs a program attached to the terminal, so it can ask for values itself. With `opts.input` the program reads
 * that text on stdin instead (CLI-009: a generated secret goes to `wrangler secret put` this way, never through
 * the arguments, the environment or the output).
 */
export const defaultRunner =
  (io: Pick<Io, 'env'>): CommandRunner =>
  (command, args, opts) =>
    new Promise((resolve) => {
      const piped = opts.input !== undefined;
      const child = spawn(command, args, { cwd: opts.cwd, env: io.env as NodeJS.ProcessEnv, stdio: piped ? ['pipe', 'inherit', 'inherit'] : 'inherit' });
      child.on('error', (error) => resolve({ code: 127, stdout: '', stderr: error.message }));
      child.on('close', (code) => resolve({ code: code ?? 1, stdout: '', stderr: '' }));
      if (piped) {
        child.stdin?.on('error', () => {});
        child.stdin?.end(opts.input);
      }
    });

/** Runs a program and captures its output; used by checks. */
export const capturingRunner =
  (io: Pick<Io, 'env'>): CommandRunner =>
  (command, args, opts) =>
    new Promise((resolve) => {
      const child = spawn(command, args, { cwd: opts.cwd, env: io.env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer =
        opts.timeoutMs === undefined
          ? null
          : setTimeout(() => {
              timedOut = true;
              child.kill('SIGKILL');
            }, opts.timeoutMs);
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
      child.on('error', (error) => {
        if (timer) clearTimeout(timer);
        resolve({ code: 127, stdout, stderr: error.message });
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        resolve(timedOut ? { code: 124, stdout, stderr: 'timed out after ' + opts.timeoutMs + ' ms' } : { code: code ?? 1, stdout, stderr });
      });
    });

/** Asks on the terminal. Without a terminal the answer is no: nothing is created unattended. */
export const defaultConfirm =
  (io: Pick<Io, 'stderr'>) =>
  async (question: string): Promise<boolean> => {
    if (!process.stdin.isTTY) {
      io.stderr.write(question + ' [y/N] (no terminal: answering no; pass --yes to run unattended)\n');
      return false;
    }
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await new Promise<string>((resolve) => rl.question(question + ' [y/N] ', resolve));
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  };
