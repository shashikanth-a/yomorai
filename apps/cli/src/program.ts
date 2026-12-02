import { Command, CommanderError } from 'commander';
import { CliExit, createOutput, errorBody, EXIT, exitCodeFor, type Io } from './io.ts';
import { registerInstallBrowser, registerMcp } from './commands/agents.ts';
import { registerConnect } from './commands/connect.ts';
import { registerDeployConfig } from './commands/deploy-config.ts';
import type { Ctx } from './commands/context.ts';
import { registerDoctor } from './commands/doctor.ts';
import { registerInit } from './commands/init.ts';
import { registerApprove, registerAudit, registerEvidence, registerFindings, registerMemory, registerSpend, registerStatus, registerTests } from './commands/inspect.ts';
import { registerReview } from './commands/review.ts';
import { registerServe } from './commands/serve.ts';

export type { Io } from './io.ts';
export { VERSION } from './release.ts';
import { VERSION } from './release.ts';

/** The whole command tree, bound to the given streams and environment so tests can run it in-process. */
export function buildProgram(io: Io): Command {
  const ctx: Ctx = { io, out: createOutput(io) };
  const program = new Command('yomorai')
    .description('Review frontend pull requests by comparing the preview deployment with production')
    .version(VERSION)
    .exitOverride()
    .configureOutput({ writeOut: (s) => void io.stdout.write(s), writeErr: (s) => void io.stderr.write(s) })
    .showSuggestionAfterError()
    .addHelpText(
      'after',
      '\nEnvironment: YOMORAI_URL, YOMORAI_TOKEN (remote mode), GITHUB_TOKEN (--pr), model API keys named in the configuration.\nRun `yomorai <command> --help` for the flags of a command.',
    );
  registerInit(program, ctx);
  registerConnect(program, ctx);
  registerDoctor(program, ctx);
  registerDeployConfig(program, ctx);
  registerReview(program, ctx);
  registerStatus(program, ctx);
  registerFindings(program, ctx);
  registerEvidence(program, ctx);
  registerTests(program, ctx);
  registerApprove(program, ctx);
  registerAudit(program, ctx);
  registerSpend(program, ctx);
  registerMemory(program, ctx);
  registerServe(program, ctx);
  registerMcp(program, ctx);
  registerInstallBrowser(program, ctx);
  // Subcommands inherit the output and exit behaviour.
  const inherit = (c: Command): void => {
    for (const sub of c.commands) {
      sub.exitOverride().configureOutput({ writeOut: (s) => void io.stdout.write(s), writeErr: (s) => void io.stderr.write(s) });
      inherit(sub);
    }
  };
  inherit(program);
  return program;
}

/** Run one command line and return its exit code (CLI-004). Never throws and never exits the process. */
export async function runCli(argv: string[], io: Io): Promise<number> {
  const out = createOutput(io);
  const wantsJson = argv.includes('--json');
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--token') out.protect(argv[i + 1]);
  try {
    await buildProgram(io).parseAsync(argv, { from: 'user' });
    return EXIT.ok;
  } catch (error) {
    if (error instanceof CliExit) {
      if (error.message) out.err(error.message);
      return error.exitCode;
    }
    if (error instanceof CommanderError) {
      // --help and --version are successes; a usage error is a configuration error.
      return error.exitCode === 0 ? EXIT.ok : EXIT.config;
    }
    const body = errorBody(error);
    if (wantsJson) out.json({ error: body });
    out.err('error: ' + body.message + ' [' + body.code + ']');
    return exitCodeFor(error);
  }
}
