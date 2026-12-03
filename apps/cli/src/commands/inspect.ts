import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { createLocalEngine } from '@yomorai/adapters-node';
import { readSpendView } from '@yomorai/core';
import { acceptNoiseCandidate, rememberFinding, removeMemoryEntry, renewMemoryEntry } from '@yomorai/engine';
import { Classification, Severity, YomoraiError, type AuditInput, type Finding, type Review, type ReviewReport, type SpendView, type TestCandidate } from '@yomorai/schemas';
import { exportReview, verifyExport, type ExportMismatch } from '@yomorai/storage';
import { CliExit, EXIT } from '../io.ts';
import { localRepository } from '../git.ts';
import { list, openLocalState, requireReview } from '../local.ts';
import { loadTestGen } from '../optional.ts';
import { abs, assertRepository, dataDirFor, readProject } from '../project.ts';
import { resolveRemote } from '../remote.ts';
import { countByClassification, findingsText, plain, spendText, statusText } from '../render.ts';
import type { CommonFlags, Ctx } from './context.ts';

const remoteOptions = (c: Command): Command =>
  c
    .option('--remote', 'read from the configured deployment instead of the local data directory')
    .option('--url <deployment>', 'deployment URL for --remote')
    .option('--data-dir <dir>', 'local data directory (default: .yomorai/data)')
    .option('--json', 'machine-readable output');

async function withLocal<T>(ctx: Ctx, flags: CommonFlags, fn: (state: Awaited<ReturnType<typeof openLocalState>>) => Promise<T>): Promise<T> {
  const state = await openLocalState(dataDirFor(ctx.io, flags.dataDir));
  try {
    return await fn(state);
  } finally {
    state.close();
  }
}

/* ------------------------------------------------------------------ status */

export function registerStatus(program: Command, ctx: Ctx): void {
  remoteOptions(program.command('status <review-id>').description('Show the state of a review')).action(async (reviewId: string, flags: CommonFlags) => {
    let review: Review;
    let report: ReviewReport | null;
    let findings: Finding[];
    if (flags.remote) {
      const detail = await resolveRemote(ctx.io, flags).getReview(reviewId);
      review = detail.review;
      report = detail.report;
      findings = detail.report?.findings ?? [];
    } else {
      [review, report, findings] = await withLocal(ctx, flags, async (s) => {
        const r = await requireReview(s, reviewId);
        return [r, await s.store.getReport(reviewId), await s.store.listFindings(reviewId)] as const;
      });
    }
    if (flags.json) {
      ctx.out.json({
        mode: flags.remote ? 'remote' : 'local',
        reviewId: review.id,
        state: review.state,
        partial: review.partial,
        conclusion: report?.conclusion ?? null,
        failure: review.failure,
        findings: countByClassification(findings),
        review,
      });
    } else ctx.out.out(statusText(review, report, findings));
  });
}

/* ---------------------------------------------------------------- findings */

function filterOf<T extends string>(value: string | undefined, schema: { safeParse(v: unknown): { success: boolean }; options: readonly T[] }, what: string): T[] | null {
  const items = list(value);
  if (!items) return null;
  for (const i of items) if (!schema.safeParse(i).success) throw new YomoraiError('invalid_input', 'Unknown ' + what + ' "' + i + '". Use: ' + schema.options.join(', ') + '.');
  return items as T[];
}

export function registerFindings(program: Command, ctx: Ctx): void {
  remoteOptions(program.command('findings <review-id>').description('List the findings of a review'))
    .option('--severity <list>', 'only these severities: critical,high,medium,low,info')
    .option('--classification <list>', 'only these classifications, e.g. confirmed_regression,unintended_change')
    .addHelpText('after', '\nWith --json the output is an array that validates against the published Finding schema.')
    .action(async (reviewId: string, flags: CommonFlags & { severity?: string; classification?: string }) => {
      const severities = filterOf(flags.severity, Severity, 'severity');
      const classifications = filterOf(flags.classification, Classification, 'classification');
      const all = flags.remote ? await resolveRemote(ctx.io, flags).findings(reviewId) : await withLocal(ctx, flags, async (s) => (await requireReview(s, reviewId), s.store.listFindings(reviewId)));
      const findings = all.filter((f) => (!severities || severities.includes(f.severity)) && (!classifications || classifications.includes(f.classification)));
      if (flags.json) ctx.out.json(findings);
      else ctx.out.out(findingsText(findings));
    });
}

/* ---------------------------------------------------------------- evidence */

const mismatchText = (m: ExportMismatch): string => '  ' + (m.path || '(archive)') + ': ' + m.reason + (m.expected ? ' expected ' + m.expected : '') + (m.actual ? ' actual ' + m.actual : '');

export function registerEvidence(program: Command, ctx: Ctx): void {
  const evidence = program.command('evidence').description('Export and verify review evidence');
  remoteOptions(evidence.command('export <review-id>').description('Write a review, its findings and its evidence to one archive, then verify it'))
    .requiredOption('--out <file.tar>', 'archive to write')
    .action(async (reviewId: string, flags: CommonFlags & { out: string }) => {
      const bytes = flags.remote ? await resolveRemote(ctx.io, flags).exportReview(reviewId) : await withLocal(ctx, flags, (s) => exportReview({ store: s.store, blobs: s.blobs, reviewId }));
      const path = abs(ctx.io, flags.out);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
      // Verify what is on disk, not what was in memory.
      const check = await verifyExport(new Uint8Array(readFileSync(path)));
      const files = check.manifest?.files ?? [];
      const missing = files.filter((f) => f.missing);
      if (flags.json)
        ctx.out.json({
          reviewId,
          path,
          bytes: bytes.byteLength,
          verified: check.ok,
          files: files.length,
          missing: missing.map((f) => ({ path: f.path, reason: f.reason ?? null })),
          mismatches: check.mismatches,
        });
      else {
        ctx.out.out('Wrote ' + path + ' (' + bytes.byteLength + ' bytes, ' + files.length + ' manifest entries).');
        if (missing.length) ctx.out.out(missing.length + ' evidence item(s) are listed but not included: ' + [...new Set(missing.map((f) => f.reason))].join(', ') + '.');
        ctx.out.out(check.ok ? 'Verified: every file matches the hash in the manifest.' : 'Verification FAILED:\n' + check.mismatches.map(mismatchText).join('\n'));
      }
      if (!check.ok) throw new CliExit(EXIT.findings);
    });
  evidence
    .command('verify <file.tar>')
    .description('Recompute every hash in an exported archive')
    .option('--json', 'machine-readable output')
    .action(async (file: string, flags: { json?: boolean }) => {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(readFileSync(abs(ctx.io, file)));
      } catch {
        throw new YomoraiError('not_found', 'Cannot read ' + abs(ctx.io, file));
      }
      const check = await verifyExport(bytes);
      if (flags.json) ctx.out.json({ path: abs(ctx.io, file), verified: check.ok, reviewId: check.manifest?.reviewId ?? null, mismatches: check.mismatches });
      else ctx.out.out(check.ok ? 'Verified: every file matches the hash in the manifest.' : 'Verification FAILED:\n' + check.mismatches.map(mismatchText).join('\n'));
      if (!check.ok) throw new CliExit(EXIT.findings);
    });
}

/* ------------------------------------------------------------------- tests */

type ExportMode = 'files' | 'patch' | 'pull-request';

export function registerTests(program: Command, ctx: Ctx): void {
  const tests = program.command('tests').description('Generated test candidates');
  remoteOptions(tests.command('generate <review-id>').description('List the test candidates of a review; export the approved ones with --export'))
    .option('--out <dir>', 'directory for exported files', 'tests/yomorai')
    .option('--export <mode>', 'export approved candidates: files, patch or pull-request (pull-request needs --remote)')
    .option('--branch <name>', 'new branch for --export pull-request')
    .action(async (reviewId: string, flags: CommonFlags & { out: string; export?: string; branch?: string }) => {
      const mode = flags.export as ExportMode | undefined;
      if (mode && !['files', 'patch', 'pull-request'].includes(mode)) throw new YomoraiError('invalid_input', '--export takes files, patch or pull-request.');
      let candidates: TestCandidate[] = [];
      let exported: { files: { path: string; content: string }[]; patch: string | null; pullRequest: { number: number; url: string } | null } | null = null;
      const approvedOf = (all: TestCandidate[]) => {
        const approved = all.filter((c) => c.state === 'approved');
        if (approved.length === 0)
          throw new YomoraiError('invalid_input', 'No approved test candidates to export for review ' + reviewId + '. Candidates are approved by a maintainer in the dashboard.');
        return approved;
      };
      if (flags.remote) {
        const client = resolveRemote(ctx.io, flags);
        const repository = (await client.getReview(reviewId)).review.target.repository;
        candidates = await client.tests(repository, { reviewId });
        if (mode) {
          const r = await client.exportTests(repository, {
            candidateIds: approvedOf(candidates).map((c) => c.id),
            mode: mode === 'pull-request' ? 'pull_request' : mode,
            directory: flags.out,
            ...(flags.branch ? { branch: flags.branch } : {}),
          });
          exported = { files: r.files, patch: r.patch, pullRequest: r.pullRequest };
        }
      } else {
        if (mode === 'pull-request') throw new YomoraiError('invalid_input', 'Opening a pull request needs a deployment: add --remote.');
        await withLocal(ctx, flags, async (s) => {
          await requireReview(s, reviewId);
          candidates = await s.store.listTestCandidates({ reviewId });
          if (!mode) return;
          const approved = approvedOf(candidates);
          const { exportCandidates } = await loadTestGen();
          if (!exportCandidates) throw new YomoraiError('invalid_config', 'Exporting test candidates needs the test generator package, which is not available in this installation.');
          const r = (await exportCandidates({ candidates: approved, mode, directory: flags.out, actor: 'local:cli' })) as {
            files?: { path: string; content: string }[];
            patch?: string | null;
            audit?: AuditInput | null;
          };
          if (r.audit) await s.store.appendAudit(r.audit);
          exported = { files: r.files ?? [], patch: r.patch ?? null, pullRequest: null };
        });
      }
      const written: string[] = [];
      if (exported && mode === 'files') {
        for (const f of exported.files) {
          if (f.path.split(/[\\/]/).includes('..') || /^([A-Za-z]:|[\\/])/.test(f.path)) throw new YomoraiError('invalid_input', 'Refusing to write outside the working directory: ' + f.path);
          const path = abs(ctx.io, f.path.startsWith(flags.out) ? f.path : join(flags.out, f.path));
          mkdirSync(dirname(path), { recursive: true });
          writeFileSync(path, f.content);
          written.push(path);
        }
      }
      if (flags.json) return ctx.out.json({ reviewId, candidates, exported: exported ? { mode, written, patch: exported.patch, pullRequest: exported.pullRequest } : null });
      if (candidates.length === 0) ctx.out.out('No test candidates for review ' + reviewId + '.');
      for (const c of candidates) ctx.out.out([c.state.padEnd(9), c.id, plain(c.route, 40), '- ' + plain(c.name), '(self-check ' + c.selfCheck.status + ')'].join(' '));
      if (exported) {
        if (mode === 'patch' && exported.patch) ctx.out.out(exported.patch);
        for (const w of written) ctx.out.out('Wrote ' + w);
        if (exported.pullRequest) ctx.out.out('Opened pull request #' + exported.pullRequest.number + ': ' + exported.pullRequest.url);
      }
    });
}

/* ----------------------------------------------------------------- approve */

export function registerApprove(program: Command, ctx: Ctx): void {
  remoteOptions(program.command('approve <pr-or-review-id>').description('Approve a review of exactly one commit'))
    .requiredOption('--sha <sha>', 'the head commit being approved')
    .option('--repo <owner/name>', 'repository, when a pull request number is given')
    .action(async (target: string, flags: CommonFlags & { sha: string; repo?: string }) => {
      if (!/^[0-9a-f]{7,40}$/i.test(flags.sha)) throw new YomoraiError('invalid_input', '--sha takes a commit SHA (7 to 40 hexadecimal characters).');
      const isPr = /^\d+$/.test(target);
      let result: { ok: true; reviewId: string; headSha: string } | { ok: false; reason: string; message: string };
      if (flags.remote) {
        const client = resolveRemote(ctx.io, flags);
        let reviewId = target;
        if (isPr) {
          const repository = assertRepository(flags.repo ?? readProject(ctx.io).repository ?? '');
          const page = await client.listReviews(repository, { pr: Number(target) });
          const match =
            page.items.find((r) => r.state === 'pending_approval' && r.headSha.startsWith(flags.sha.toLowerCase())) ?? page.items.find((r) => r.headSha.startsWith(flags.sha.toLowerCase()));
          if (!match) throw new YomoraiError('not_found', 'No review of ' + repository + '#' + target + ' at ' + flags.sha + ' exists on the deployment.');
          reviewId = match.id;
        }
        result = await client.approve(reviewId, flags.sha);
      } else {
        result = await withLocal(ctx, flags, async (s) => {
          let repository: string;
          let prNumber: number;
          if (isPr) {
            repository = assertRepository(flags.repo ?? readProject(ctx.io).repository ?? '');
            prNumber = Number(target);
          } else {
            const review = await requireReview(s, target);
            repository = review.target.repository;
            prNumber = review.target.prNumber;
          }
          const saved = await s.store.getConfig(repository);
          if (!saved) throw new YomoraiError('not_found', 'No local reviews of ' + repository + ' exist in this data directory.');
          const engine = await createLocalEngine({ repository, config: saved.config, configVersion: saved.version, dataDir: dataDirFor(ctx.io, flags.dataDir) });
          try {
            const current = engine.coordinator.currentReview(prNumber);
            const sha = current && current.target.headSha.startsWith(flags.sha.toLowerCase()) ? current.target.headSha : flags.sha;
            const r = engine.coordinator.approve({ prNumber, sha, actor: 'local:cli', permission: 'admin', channel: 'cli' });
            return r.ok ? { ok: true as const, reviewId: current?.id ?? target, headSha: sha } : { ok: false as const, reason: r.reason, message: r.message };
          } finally {
            await engine.close();
          }
        });
      }
      if (flags.json) ctx.out.json(result);
      else ctx.out.out(result.ok ? 'Approved review ' + result.reviewId + ' at ' + result.headSha + '.' : 'Not approved (' + result.reason + '): ' + result.message);
      if (!result.ok) throw new CliExit(EXIT.config);
    });
}

/* ------------------------------------------------------------------- audit */

export function registerAudit(program: Command, ctx: Ctx): void {
  const audit = program.command('audit').description('The audit log');
  remoteOptions(audit.command('verify').description('Recompute the audit hash chain and report the first break')).action(async (flags: CommonFlags) => {
    const result = flags.remote ? await resolveRemote(ctx.io, flags).auditVerify() : await withLocal(ctx, flags, (s) => s.store.verifyAudit());
    if (flags.json) ctx.out.json(result);
    else
      ctx.out.out(
        result.ok
          ? 'Audit log intact: ' + result.records + ' record(s) verified.'
          : 'growing' in result
            ? 'Audit log still being written: ' + result.reason + '. Run again when it is quiet.'
            : 'Audit chain BROKEN at record ' + result.brokenAtSeq + ': ' + result.reason,
      );
    if (!result.ok) throw new CliExit('growing' in result ? EXIT.incomplete : EXIT.findings);
  });
}

/* ------------------------------------------------------------------- spend */

/** BUDGET-008: spend per review, or per repository or installation by day and month. */
export function registerSpend(program: Command, ctx: Ctx): void {
  remoteOptions(program.command('spend [review-id]').description('Estimated spend of a review, or of the repository (or installation) for a period'))
    .option('--period <period>', 'YYYY-MM or YYYY-MM-DD (default: this month)')
    .option('--installation', 'the whole installation instead of the repository')
    .option('--repo <owner/name>', 'repository; defaults to the linked project')
    .action(async (reviewId: string | undefined, flags: CommonFlags & { period?: string; installation?: boolean; repo?: string }) => {
      const period = flags.period ?? new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])(-\d{2})?$/.test(period)) throw new YomoraiError('invalid_input', '--period takes YYYY-MM or YYYY-MM-DD.');
      let view: SpendView;
      if (flags.remote) {
        const client = resolveRemote(ctx.io, flags);
        view = reviewId
          ? await client.reviewSpend(reviewId)
          : await client.spend(assertRepository(flags.repo ?? readProject(ctx.io).repository ?? ''), { period, scope: flags.installation ? 'installation' : 'repository' });
      } else {
        view = await withLocal(ctx, flags, async (s) => {
          if (reviewId) return readSpendView(s.store, { kind: 'review', id: (await requireReview(s, reviewId)).id, period: null });
          const repository = flags.repo ?? (await localRepository(ctx.io));
          return readSpendView(s.store, flags.installation ? { kind: 'installation', id: 'local', period } : { kind: 'repository', id: repository, period });
        });
      }
      if (flags.json) ctx.out.json(view);
      else ctx.out.out(spendText(view));
      if (!view.verified) throw new CliExit(view.stillWriting ? EXIT.incomplete : EXIT.findings);
    });
}

/* ------------------------------------------------------------------ memory */

/**
 * CLASS-014: repository memory, created, renewed and removed only by a maintainer. Locally, the person
 * running the command owns the data directory and acts as the maintainer; remotely the deployment checks.
 */
export function registerMemory(program: Command, ctx: Ctx): void {
  const memory = program.command('memory').description('Remembered noise masks and accepted differences (maintainers only)');
  // CLI-010: the repository local reviews are recorded under; `--repo local/review` reaches older ones.
  const repoOf = async (flags: { repo?: string }) => flags.repo ?? (await localRepository(ctx.io));
  const actor = () => ({ login: 'local:' + (ctx.io.env.USER ?? 'user'), maintainer: true });
  const now = () => Date.now();
  const show = (flags: CommonFlags, value: unknown, text: string) => (flags.json ? ctx.out.json(value) : ctx.out.out(text));
  remoteOptions(memory.command('list').description('List entries and proposed noise masks'))
    .option('--repo <owner/name>', 'repository')
    .action(async (flags: CommonFlags & { repo?: string }) => {
      const repository = await repoOf(flags);
      const result = flags.remote
        ? await resolveRemote(ctx.io, flags).memory(assertRepository(repository))
        : await withLocal(ctx, flags, async (s) => ({
            entries: (await s.store.listMemoryEntries(repository)).map((e) => ({ ...e, active: !e.removedAt && e.expiresAt > new Date().toISOString() })),
            candidates: (await s.store.listNoiseCandidates(repository)).filter((c) => c.state === 'proposed'),
          }));
      show(
        flags,
        result,
        [
          ...result.entries.map((e) => e.id + '  ' + e.kind + '  ' + plain(e.description) + '  by ' + e.createdBy + (e.active ? '  expires ' + e.expiresAt : e.removedAt ? '  removed' : '  expired')),
          ...result.candidates.map((c) => c.id + '  proposed noise mask  ' + plain(c.description) + '  (' + c.seenIn + ' of ' + c.outOf + ' reviews)'),
        ].join('\n') || 'No memory entries or proposals.',
      );
    });
  remoteOptions(memory.command('remember <review-id> <finding-id>').description('Remember a finding as an accepted difference or a noise mask'))
    .option('--kind <kind>', 'accepted_baseline or noise_mask', 'accepted_baseline')
    .option('--days <n>', 'expiry in days (1-180, default 30)')
    .option('--repo <owner/name>', 'repository')
    .action(async (reviewId: string, findingId: string, flags: CommonFlags & { kind: string; days?: string; repo?: string }) => {
      if (flags.kind !== 'accepted_baseline' && flags.kind !== 'noise_mask') throw new YomoraiError('invalid_input', '--kind is accepted_baseline or noise_mask.');
      const days = flags.days ? Number(flags.days) : undefined;
      const entry = flags.remote
        ? await resolveRemote(ctx.io, flags).remember(assertRepository(await repoOf(flags)), { reviewId, findingId, kind: flags.kind, ...(days ? { days } : {}) })
        : await withLocal(ctx, flags, async (s) => {
            const review = await requireReview(s, reviewId);
            const finding = (await s.store.listFindings(review.id)).find((f) => f.id === findingId);
            if (!finding) throw new YomoraiError('not_found', 'Finding ' + findingId + ' does not exist in review ' + reviewId + '.');
            return rememberFinding(s.store, {
              repository: review.target.repository,
              finding,
              kind: flags.kind as 'accepted_baseline',
              actor: actor(),
              ...(days ? { days } : {}),
              nowMs: now(),
              id: 'mem_' + crypto.randomUUID().slice(0, 12),
            });
          });
      show(flags, entry, 'Remembered ' + entry.id + ' (' + entry.kind + '), expires ' + entry.expiresAt + '.');
    });
  remoteOptions(memory.command('accept <candidate-id>').description('Accept a proposed noise mask'))
    .option('--days <n>', 'expiry in days')
    .option('--repo <owner/name>', 'repository')
    .action(async (candidateId: string, flags: CommonFlags & { days?: string; repo?: string }) => {
      const days = flags.days ? Number(flags.days) : undefined;
      const repository = await repoOf(flags);
      const entry = flags.remote
        ? await resolveRemote(ctx.io, flags).remember(assertRepository(repository), { candidateId, ...(days ? { days } : {}) })
        : await withLocal(ctx, flags, (s) =>
            acceptNoiseCandidate(s.store, { repository, candidateId, actor: actor(), ...(days ? { days } : {}), nowMs: now(), id: 'mem_' + crypto.randomUUID().slice(0, 12) }),
          );
      show(flags, entry, 'Accepted as ' + entry.id + ', expires ' + entry.expiresAt + '.');
    });
  remoteOptions(memory.command('renew <entry-id>').description('Extend an entry'))
    .option('--days <n>', 'expiry in days from now')
    .option('--repo <owner/name>', 'repository')
    .action(async (entryId: string, flags: CommonFlags & { days?: string; repo?: string }) => {
      const days = flags.days ? Number(flags.days) : undefined;
      const repository = await repoOf(flags);
      const entry = flags.remote
        ? await resolveRemote(ctx.io, flags).renewMemory(assertRepository(repository), entryId, days)
        : await withLocal(ctx, flags, (s) => renewMemoryEntry(s.store, { repository, id: entryId, actor: actor(), ...(days ? { days } : {}), nowMs: now() }));
      show(flags, entry, 'Renewed ' + entry.id + ' until ' + entry.expiresAt + '.');
    });
  remoteOptions(memory.command('remove <entry-id>').description('Remove an entry'))
    .option('--repo <owner/name>', 'repository')
    .action(async (entryId: string, flags: CommonFlags & { repo?: string }) => {
      const repository = await repoOf(flags);
      const entry = flags.remote
        ? await resolveRemote(ctx.io, flags).removeMemory(assertRepository(repository), entryId)
        : await withLocal(ctx, flags, (s) => removeMemoryEntry(s.store, { repository, id: entryId, actor: actor(), nowMs: now() }));
      show(flags, entry, 'Removed ' + entry.id + '.');
    });
}
