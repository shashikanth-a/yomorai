import { YomoraiError, type ErrorCode } from '@yomorai/schemas';

/** Everything a command touches outside its arguments, so commands can run in-process under test. */
export interface Writer {
  write(chunk: string): unknown;
}

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs an external program (only `init --cloudflare` uses one). Tests pass a fake. */
/** `timeoutMs`: stop the program after this long (exit code 124); honoured by the capturing runner. */
export type CommandRunner = (command: string, args: string[], opts: { cwd: string; input?: string; timeoutMs?: number }) => Promise<CommandResult>;

export interface Io {
  stdout: Writer;
  stderr: Writer;
  env: Record<string, string | undefined>;
  cwd: string;
  fetch: typeof fetch;
  /** Home directory for the credentials file; defaults to `env.HOME`. */
  home?: string;
  /** External command runner; defaults to spawning the program. */
  run?: CommandRunner;
  /** Asks a yes/no question; defaults to reading a line from the terminal. */
  confirm?: (question: string) => Promise<boolean>;
}

/** CLI-004 */
export const EXIT = { ok: 0, findings: 1, config: 2, incomplete: 3 } as const;

/** Ends a command with an exit code after its output has been written. */
export class CliExit extends Error {
  readonly exitCode: number;
  constructor(exitCode: number, message = '') {
    super(message);
    this.name = 'CliExit';
    this.exitCode = exitCode;
  }
}

const CONFIG_CODES: ErrorCode[] = ['invalid_config', 'invalid_input', 'not_authorized', 'not_found', 'origin_not_allowed'];

/** Configuration, input and authorization problems are 2; anything else that stops a command is 3. */
export function exitCodeFor(error: unknown): number {
  if (error instanceof CliExit) return error.exitCode;
  if (error instanceof YomoraiError) return CONFIG_CODES.includes(error.code) ? EXIT.config : EXIT.incomplete;
  return EXIT.incomplete;
}

/** Names of environment variables whose values must never be written out. */
const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)$/;

export interface Output {
  /** Human or machine output on stdout. */
  out(text: string): void;
  /** Diagnostics on stderr. */
  err(text: string): void;
  json(value: unknown): void;
  redact(text: string): string;
  /** Register a value that must not appear in any later output. */
  protect(value: string | null | undefined): void;
}

export function createOutput(io: Io): Output {
  // Exact values only: the CLI prints schema-valid JSON, so nothing is rewritten by pattern.
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(io.env)) if (value && value.length >= 6 && SECRET_ENV.test(name)) secrets.add(value);
  const redact = (text: string) => {
    let out = text;
    for (const s of secrets) if (out.includes(s)) out = out.split(s).join('[REDACTED]');
    return out;
  };
  return {
    out: (text) => void io.stdout.write(redact(text.endsWith('\n') ? text : text + '\n')),
    err: (text) => void io.stderr.write(redact(text.endsWith('\n') ? text : text + '\n')),
    json: (value) => void io.stdout.write(redact(JSON.stringify(value, null, 2)) + '\n'),
    redact,
    protect(value) {
      if (value && value.length >= 6) secrets.add(value);
    },
  };
}

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function errorBody(error: unknown): { code: string; message: string; retryable: boolean } {
  if (error instanceof YomoraiError) return { code: error.code, message: error.message, retryable: error.retryable };
  return { code: 'internal', message: errorMessage(error), retryable: false };
}
