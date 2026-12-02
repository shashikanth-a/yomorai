/**
 * Scores on traces (VERIFY-013): evaluation runs and reviews attach their scores (gate override rate,
 * inconclusive rate, schema validity, judge scores, human verdicts) to their trace in the tracing backend.
 * Under the retention policy `metadata_only` (or `none`) only the score's name, value and identifiers are
 * exported: never a comment, which could carry prompt or reply text.
 *
 * The deployment's limits (LIFE-016, LIFE-017, LIFE-018) apply as well: a review not sampled sends no
 * score, `YOMORAI_TRACE_CONTENT=metadata` drops every comment, and `none` sends nothing.
 */
import { limitScoreExporter, traceLimitsFromEnv } from './limits.ts';

export interface Score {
  name: string;
  value: number;
  /** Free text, exported only under retention `full`. */
  comment?: string;
  /** VERIFY-012: a judge score of output from the judge's own model family; it gates no threshold. */
  advisory?: boolean;
}

export type ScoreRetention = 'full' | 'metadata_only' | 'none';

export interface ScoreRecord {
  traceId: string;
  name: string;
  value: number;
  dataType: 'NUMERIC';
  comment?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface ScoreExporter {
  export(records: ScoreRecord[]): Promise<void>;
}

/** What may leave for the backend, given the retention policy. */
export function scoreRecords(traceId: string, scores: Score[], retention: ScoreRetention, ids: Record<string, string> = {}): ScoreRecord[] {
  return scores
    .filter((s) => Number.isFinite(s.value))
    .map((s) => ({
      traceId,
      name: s.name,
      value: s.value,
      dataType: 'NUMERIC' as const,
      ...(retention === 'full' && s.comment ? { comment: s.comment } : {}),
      metadata: { ...ids, ...(s.advisory ? { advisory: true } : {}) },
    }));
}

/** Langfuse's public scores endpoint; no SDK. */
export function langfuseScoreExporter(o: { publicKey: string; secretKey: string; baseUrl: string; fetch?: typeof fetch }): ScoreExporter {
  const doFetch = o.fetch ?? fetch;
  const auth = btoa(o.publicKey + ':' + o.secretKey);
  return {
    async export(records) {
      for (const r of records) {
        const res = await doFetch(o.baseUrl.replace(/\/+$/, '') + '/api/public/scores', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Basic ' + auth },
          body: JSON.stringify(r),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error('score export failed: HTTP ' + res.status);
      }
    },
  };
}

/** A score exporter from environment-style settings; null when Langfuse is not configured. */
export function scoreExporterFromEnv(env: Record<string, string | undefined>, f?: typeof fetch): ScoreExporter | null {
  if (!env.LANGFUSE_PUBLIC_KEY || !env.LANGFUSE_SECRET_KEY) return null;
  return limitScoreExporter(
    langfuseScoreExporter({
      publicKey: env.LANGFUSE_PUBLIC_KEY,
      secretKey: env.LANGFUSE_SECRET_KEY,
      baseUrl: env.LANGFUSE_BASE_URL ?? env.LANGFUSE_HOST ?? 'https://cloud.langfuse.com',
      ...(f ? { fetch: f } : {}),
    }),
    traceLimitsFromEnv(env),
  );
}
