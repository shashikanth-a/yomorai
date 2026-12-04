import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { AuditVerifyResponse, ModelSettingsResponse, ModelTestRequest, ModelTestResponse, SpendView } from '@yomorai/schemas/light';
import type {
  ApiTokenView,
  AuditRecord,
  AuthProfileView,
  ConfigResponse,
  EvidenceView,
  Finding,
  FindingDetail,
  MeResponse,
  Page,
  MemoryEntry,
  NoiseCandidate,
  RepoSettings,
  RepositoryDetail,
  RepositorySummary,
  ReviewDetail,
  ReviewSummary,
  TestCandidate,
  UsageResponse,
} from '@yomorai/schemas';
import { getBlob, getJson, getParsed, isApiFailure, onDemand, repoPath, sendParsed } from './client.ts';

const enc = encodeURIComponent;

export const keys = {
  me: ['me'] as const,
  repos: ['repos'] as const,
  repo: (r: string) => ['repo', r] as const,
  config: (r: string) => ['config', r] as const,
  reviews: (r: string) => ['reviews', r] as const,
  review: (id: string) => ['review', id] as const,
  findings: (id: string) => ['findings', id] as const,
  finding: (id: string, fid: string) => ['finding', id, fid] as const,
  evidence: (id: string) => ['evidence', id] as const,
  tests: (r: string) => ['tests', r] as const,
  usage: (r: string, month: string) => ['usage', r, month] as const,
  audit: (r: string) => ['audit', r] as const,
  auditVerify: ['audit-verify'] as const,
  authProfiles: (r: string) => ['auth-profiles', r] as const,
  tokens: (r: string) => ['tokens', r] as const,
  reviewSpend: (id: string) => ['review-spend', id] as const,
  spend: (r: string, period: string, scope: SpendScope) => ['spend', r, period, scope] as const,
  repoSettings: (r: string) => ['repo-settings', r] as const,
  memory: (r: string) => ['memory', r] as const,
  models: (r: string) => ['models', r] as const,
};

export type SpendScope = 'repository' | 'installation';
/** `GET /api/repos/:owner/:repo/memory`: entries with whether each applies now, and proposals awaiting a maintainer (CLASS-014). */
export interface MemoryResponse {
  entries: (MemoryEntry & { active: boolean })[];
  candidates: NoiseCandidate[];
}

export const useMe = (): UseQueryResult<MeResponse> => useQuery({ queryKey: keys.me, queryFn: ({ signal }) => getJson<MeResponse>('/api/me', signal) });
export const useRepos = (): UseQueryResult<RepositorySummary[]> => useQuery({ queryKey: keys.repos, queryFn: ({ signal }) => getJson<RepositorySummary[]>('/api/repos', signal) });
export const useRepo = (r: string): UseQueryResult<RepositoryDetail> => useQuery({ queryKey: keys.repo(r), queryFn: ({ signal }) => getJson<RepositoryDetail>(repoPath(r), signal) });
export const useConfig = (r: string): UseQueryResult<ConfigResponse> => useQuery({ queryKey: keys.config(r), queryFn: ({ signal }) => getJson<ConfigResponse>(repoPath(r) + '/config', signal) });

export const fetchReviews = (r: string, cursor: string | null, signal?: AbortSignal): Promise<Page<ReviewSummary>> =>
  getJson<Page<ReviewSummary>>(repoPath(r) + '/reviews?limit=50' + (cursor ? '&cursor=' + enc(cursor) : ''), signal);

export const useReview = (id: string, refetchMs: number | false = false): UseQueryResult<ReviewDetail> =>
  useQuery({ queryKey: keys.review(id), queryFn: ({ signal }) => getJson<ReviewDetail>('/api/reviews/' + enc(id), signal), refetchInterval: refetchMs });
export const useFindings = (id: string): UseQueryResult<Finding[]> =>
  useQuery({ queryKey: keys.findings(id), queryFn: ({ signal }) => getJson<Finding[]>('/api/reviews/' + enc(id) + '/findings', signal) });
export const useFinding = (id: string, fid: string): UseQueryResult<FindingDetail> =>
  useQuery({ queryKey: keys.finding(id, fid), queryFn: ({ signal }) => getJson<FindingDetail>('/api/reviews/' + enc(id) + '/findings/' + enc(fid), signal) });
export const useReviewEvidence = (id: string): UseQueryResult<EvidenceView[]> =>
  useQuery({ queryKey: keys.evidence(id), queryFn: ({ signal }) => getJson<EvidenceView[]>('/api/reviews/' + enc(id) + '/evidence', signal) });

export const useTests = (r: string): UseQueryResult<TestCandidate[]> => useQuery({ queryKey: keys.tests(r), queryFn: ({ signal }) => getJson<TestCandidate[]>(repoPath(r) + '/tests', signal) });
export const useUsage = (r: string, month: string): UseQueryResult<UsageResponse> =>
  useQuery({ queryKey: keys.usage(r, month), queryFn: ({ signal }) => getJson<UsageResponse>(repoPath(r) + '/usage' + (month ? '?month=' + enc(month) : ''), signal) });
export const fetchAudit = (r: string, beforeSeq: number | null, signal?: AbortSignal): Promise<AuditRecord[]> =>
  getJson<AuditRecord[]>(repoPath(r) + '/audit?limit=100' + (beforeSeq ? '&beforeSeq=' + beforeSeq : ''), signal);
/**
 * Typed boundary: the light schemas (`zod/mini`), loaded on the first read that needs them so the code that
 * validates does not weigh on the dashboard's first load.
 */
const schemas = onDemand(() => import('@yomorai/schemas/light'));

/** AUDIT-005, AUDIT-008: read through its schema, so a malformed answer is an error, never a verdict. */
export const fetchAuditVerify = async (signal?: AbortSignal): Promise<AuditVerifyResponse> => getParsed((await schemas()).AuditVerifyResponse, '/api/audit/verify', signal);
export const useAuditVerify = (): UseQueryResult<AuditVerifyResponse> => useQuery({ queryKey: keys.auditVerify, queryFn: ({ signal }) => fetchAuditVerify(signal) });
export const useAuthProfiles = (r: string): UseQueryResult<AuthProfileView[]> =>
  useQuery({ queryKey: keys.authProfiles(r), queryFn: ({ signal }) => getJson<AuthProfileView[]>(repoPath(r) + '/auth-profiles', signal) });
export const useTokens = (r: string, enabled: boolean): UseQueryResult<ApiTokenView[]> =>
  useQuery({ queryKey: keys.tokens(r), queryFn: ({ signal }) => getJson<ApiTokenView[]>(repoPath(r) + '/tokens', signal), enabled });

/** BUDGET-008: spend from the ledger, per review and per repository or installation, read through its schema. */
export const fetchReviewSpend = async (id: string, signal?: AbortSignal): Promise<SpendView> => getParsed((await schemas()).SpendView, '/api/reviews/' + enc(id) + '/spend', signal);
export const fetchSpend = async (r: string, period: string, scope: SpendScope, signal?: AbortSignal): Promise<SpendView> =>
  getParsed((await schemas()).SpendView, repoPath(r) + '/spend?period=' + enc(period) + '&scope=' + scope, signal);
export const useReviewSpend = (id: string, refetchMs: number | false = false): UseQueryResult<SpendView> =>
  useQuery({ queryKey: keys.reviewSpend(id), queryFn: ({ signal }) => fetchReviewSpend(id, signal), refetchInterval: refetchMs });
export const useSpend = (r: string, period: string, scope: SpendScope): UseQueryResult<SpendView> =>
  useQuery({ queryKey: keys.spend(r, period, scope), queryFn: ({ signal }) => fetchSpend(r, period, scope, signal) });
export const useRepoSettings = (r: string): UseQueryResult<RepoSettings> =>
  useQuery({ queryKey: keys.repoSettings(r), queryFn: ({ signal }) => getJson<RepoSettings>(repoPath(r) + '/settings', signal) });
/** DASH-013: the models in effect and the catalogue, read through their schema. */
export const fetchModelSettings = async (r: string, signal?: AbortSignal): Promise<ModelSettingsResponse> => getParsed((await schemas()).ModelSettingsResponse, repoPath(r) + '/models', signal);
/** DASH-014: a model test, its answer read through its schema (typed boundary). */
export const testModel = async (r: string, body: ModelTestRequest): Promise<ModelTestResponse> => sendParsed((await schemas()).ModelTestResponse, 'POST', repoPath(r) + '/models/test', body);
export const useModelSettings = (r: string): UseQueryResult<ModelSettingsResponse> => useQuery({ queryKey: keys.models(r), queryFn: ({ signal }) => fetchModelSettings(r, signal) });
export const useMemory = (r: string): UseQueryResult<MemoryResponse> => useQuery({ queryKey: keys.memory(r), queryFn: ({ signal }) => getJson<MemoryResponse>(repoPath(r) + '/memory', signal) });

/** Evidence bytes are immutable for a given id, so they are fetched once. A failure (integrity, expiry) is not retried. */
const contentOptions = { staleTime: Infinity, gcTime: 10 * 60_000, retry: false as const, refetchOnWindowFocus: false as const };

/** The verified bytes of an image, as an object URL. Fetched so the bearer token is sent. */
export function useEvidenceImage(item: Pick<EvidenceView, 'id' | 'contentUrl' | 'sha256'> | null | undefined): UseQueryResult<string> {
  return useQuery({
    queryKey: ['evidence-image', item?.id, item?.sha256],
    queryFn: async ({ signal }) => URL.createObjectURL(await getBlob(item!.contentUrl, signal)),
    enabled: !!item,
    ...contentOptions,
  });
}

/** The verified JSON content of an evidence item. */
export function useEvidenceJson<T>(item: Pick<EvidenceView, 'id' | 'contentUrl' | 'sha256'> | null | undefined): UseQueryResult<T> {
  return useQuery({
    queryKey: ['evidence-json', item?.id, item?.sha256],
    queryFn: ({ signal }) => getJson<T>(item!.contentUrl, signal),
    enabled: !!item,
    ...contentOptions,
  });
}

/** A 4xx or a response the dashboard cannot read is not retried; it would only fail the same way. */
export const retryUnlessClientError = (count: number, error: unknown): boolean => !(isApiFailure(error) && ((error.status >= 400 && error.status < 500) || error.unreadable)) && count < 2;
