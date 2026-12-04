import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from './env.ts';
import { probeHere, type ProbeDeps, type ProbeReport } from './placement.ts';

/** The probe's dependencies from a Worker, Durable Object or Workflow environment (DEPLOYOPS-013). */
export const probeDepsOf = (env: Pick<Env, 'DB' | 'EVIDENCE'>): ProbeDeps => ({
  fetch: (input, init) => fetch(input, init),
  db: env.DB,
  bucket: env.EVIDENCE,
  // The Workers clock advances across I/O, which is what is timed here.
  now: () => Date.now(),
});

/**
 * DEPLOYOPS-013: one step that reports where a Workflow step of this deployment runs and its round trips to D1 and
 * R2. Started by `/healthz/placement` (from the Worker, or from a repository's agent as review Workflows are), with
 * the deployment's location hint. The check deletes each instance once it has read its result; one it could not
 * delete (still running at the deadline) ends with its retention of a day.
 */
export class PlacementProbeWorkflow extends WorkflowEntrypoint<Env, Record<string, never>> {
  override async run(_event: Readonly<WorkflowEvent<Record<string, never>>>, step: WorkflowStep): Promise<ProbeReport> {
    // Not retried: a failed probe is reported as failed, never measured twice and averaged away.
    return step.do('probe', { retries: { limit: 0, delay: '1 second' }, timeout: '1 minute' }, async () => (await probeHere(probeDepsOf(this.env))) as never);
  }
}

/** A new probe instance's options: a fresh id, and retention of a day. */
export const probeInstanceOptions = (): { id: string; retention: { successRetention: '1 day'; errorRetention: '1 day' } } => ({
  id: 'placement-' + Date.now().toString(36) + '-' + crypto.randomUUID().slice(0, 8),
  retention: { successRetention: '1 day', errorRetention: '1 day' },
});
