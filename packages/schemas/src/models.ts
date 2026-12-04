/**
 * What the provider documentation says about the models Yomorai ships defaults for (MODEL-014, MODEL-015).
 * A setting is sent to a model only when its documentation lists it; anything else is a configuration
 * error, never a silently ignored parameter. Each entry records where and when it was read.
 */

export type StructuredMode = 'json_schema' | 'json_object' | 'none';

export interface ReasoningControl {
  /** The request parameter the effort maps to. */
  parameter: 'reasoning_effort' | 'chat_template_kwargs.enable_thinking';
  /** Effort values accepted, in increasing order of effort. `none` disables reasoning where allowed. */
  values: readonly string[];
  /** The model's own default when the parameter is not sent. */
  default: string;
}

/** A sampling request field. `temperature` is part of every chat-completions request. */
export type SamplingParameter = 'temperature' | 'top_p' | 'top_k';

/**
 * MODEL-017: the sampling Yomorai uses for a model when a call profile sets none: the vendor's published
 * recommendation, unless a measurement on Yomorai's own calls chose otherwise (the entry's comment gives the
 * numbers). A field is present only when the vendor documents it and the provider accepts it (`samplingParameters`).
 */
export interface RecommendedSampling {
  temperature?: number;
  /** Sent as `top_p`. */
  topP?: number;
  /** Sent as `top_k`. */
  topK?: number;
  /** Where the recommendation is published, or the measurement that set it. */
  source: string;
}

/** Provider list price in US dollars per million tokens, as read on the entry's `verifiedOn` date. */
export interface CataloguePrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Absent: cached input is charged as input. */
  cachedInputPerMTok?: number;
}

export interface DocumentedModel {
  id: string;
  /** Model family, for the judge-independence rule (VERIFY-012). */
  family: string;
  contextTokens: number;
  /** null: the documentation does not say. */
  imageInput: boolean | null;
  structuredOutput: readonly StructuredMode[];
  reasoning: ReasoningControl | null;
  /** The provider requires paid billing for this model. */
  paidOnly: boolean;
  source: string;
  verifiedOn: string;
  /**
   * MODEL-017: the sampling fields the provider accepts for this model, checked by live calls on `verifiedOn`
   * (a field it validates is accepted). Absent: `temperature` and `top_p`, the chat-completions protocol's own.
   */
  samplingParameters?: readonly SamplingParameter[];
  /** MODEL-017: default sampling; absent: temperature 0. */
  sampling?: RecommendedSampling;
  /** BUDGET-007: the list price; the built-in price table (`PRICE_TABLE` in `@yomorai/core`) is built from it. */
  price?: CataloguePrice;
  /** Not yet checked against its documentation: it may not be configured (task 4.8). */
  unverified?: true;
}

const page = (name: string) => 'https://developers.cloudflare.com/workers-ai/models/' + name + '/';

export const DOCUMENTED_MODELS: Readonly<Record<string, DocumentedModel>> = {
  '@cf/google/gemma-4-26b-a4b-it': {
    id: '@cf/google/gemma-4-26b-a4b-it',
    family: 'gemma',
    contextTokens: 256_000,
    imageInput: true,
    structuredOutput: ['json_schema', 'json_object', 'none'],
    // On/off only: `none` sends enable_thinking: false, `on` sends true (the model's default).
    reasoning: { parameter: 'chat_template_kwargs.enable_thinking', values: ['none', 'on'], default: 'on' },
    paidOnly: false,
    source: page('gemma-4-26b-a4b-it'),
    verifiedOn: '2026-12-01',
    // The input schema lists top_p; the server also validates top_k (a string is refused): checked live 2026-12-04.
    samplingParameters: ['temperature', 'top_p', 'top_k'],
    // Google's "standardized sampling configuration across all use cases". As the intent linker on the link
    // evaluation (2 cases × 5 runs, 2026-12-04) it matched temperature 0: link precision 1 and 0 of 10 proposals
    // refused either way, 46 (temperature 0) and 47 output tokens per call on average.
    sampling: { temperature: 1.0, topP: 0.95, topK: 64, source: 'https://ai.google.dev/gemma/docs/core/model_card_4' },
    price: { inputPerMTok: 0.1, outputPerMTok: 0.3 },
  },
  '@cf/qwen/qwen3.8-27b': {
    id: '@cf/qwen/qwen3.8-27b',
    family: 'qwen',
    contextTokens: 262_144,
    imageInput: true,
    structuredOutput: ['json_schema', 'json_object', 'none'],
    reasoning: { parameter: 'reasoning_effort', values: ['low', 'medium', 'xhigh'], default: 'xhigh' },
    paidOnly: false,
    source: page('qwen3.8-27b'),
    verifiedOn: '2026-12-01',
    // The input schema lists top_p; the server also validates top_k (a string is refused): checked live 2026-12-04.
    samplingParameters: ['temperature', 'top_p', 'top_k'],
    // Qwen3's thinking-mode guidance is temperature 0.6, top_p 0.95, top_k 20 and "do not use greedy decoding"
    // (https://huggingface.co/Qwen/Qwen3-32B#best-practices). Measured 2026-12-04 it was no better than
    // temperature 0, so 0 stays:
    //   vision (10 differences × 5 runs): valid 50/50 each; latency p50 13.0 vs 14.9 s, p95 38.2 vs 43.6 s; output
    //     tokens mean 562 vs 554; the same severity in all 5 runs for 7 vs 10 of 10 differences.
    //   intent (8 requests × 3 runs, json_object): valid 11/24 each, every failure cut off at the output limit or
    //     without text at both settings; grounded items 26/28 vs 25/27.
    //   classification (replay set × 3 runs): agreement after the gate 0.905 each; output tokens mean 2,403 vs 2,302;
    //     call latency p50 50.7 vs 47.8 s, p95 84.2 vs 92.7 s.
    // No reply at temperature 0 repeated itself endlessly (largest vision reply 919 tokens, all finished).
    sampling: { temperature: 0, source: 'openspec/changes/model-defaults-sampling/design.md' },
    price: { inputPerMTok: 0.45, outputPerMTok: 3.2, cachedInputPerMTok: 0.05 },
  },
  '@cf/zai-org/glm-5.3': {
    id: '@cf/zai-org/glm-5.3',
    family: 'glm',
    contextTokens: 1_048_576,
    imageInput: null,
    structuredOutput: ['json_schema', 'json_object', 'none'],
    // Reasoning cannot be disabled.
    reasoning: { parameter: 'reasoning_effort', values: ['low', 'high', 'max'], default: 'max' },
    paidOnly: true,
    source: page('glm-5.3'),
    verifiedOn: '2026-12-01',
    // The input schema lists top_p; the server also validates top_k (a string is refused): checked live 2026-12-04.
    samplingParameters: ['temperature', 'top_p', 'top_k'],
    // Z.ai evaluates GLM-5 at temperature 1.0, top_p 0.95 (0.7 for agentic tasks); measured on the replay set
    // (2026-12-04, 5 runs each) it was no better than temperature 0, and slower:
    //   intent (8 requests): schema-valid 40/40 at 0, 1.0/0.95 and 0.7; grounded items 143/151, 146/148, 132/139;
    //     output tokens mean 450, 475, 433; latency p50 3.4, 3.8, 3.7 s, p95 4.8, 5.7, 4.9 s.
    //   classification (5 calls, 21 labelled observations): agreement after the gate 0.914, 0.933, 0.914 (minimum
    //     0.905 each); first-try schema-valid 1.0 each; output tokens mean 1,142, 1,212, 1,203; call latency p50
    //     6.8, 8.3, 7.3 s, p95 9.8, 12.7, 11.7 s.
    sampling: { temperature: 0, source: 'openspec/changes/model-defaults-sampling/design.md' },
    price: { inputPerMTok: 1.4, outputPerMTok: 4.4, cachedInputPerMTok: 0.26 },
  },
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': {
    id: '@cf/deepseek-ai/deepseek-v4.1-flash-1017',
    family: 'deepseek',
    contextTokens: 1_048_576,
    imageInput: true,
    structuredOutput: ['json_schema', 'json_object', 'none'],
    reasoning: { parameter: 'reasoning_effort', values: ['none', 'low', 'high', 'max'], default: 'high' },
    paidOnly: true,
    source: page('deepseek-v4.1-flash-1017'),
    verifiedOn: '2026-12-01',
    // The vendor publishes no sampling recommendation for this model: temperature 0.
    price: { inputPerMTok: 0.3, outputPerMTok: 1.2, cachedInputPerMTok: 0.006 },
  },
  '@cf/mistralai/mistral-small-3.1-24b-instruct': {
    id: '@cf/mistralai/mistral-small-3.1-24b-instruct',
    family: 'mistral',
    contextTokens: 128_000,
    imageInput: true,
    // The model's input schema names `guided_json`; Workers AI also takes `response_format`. Checked live on
    // 2026-12-04: a `json_schema` the prompt contradicts is followed (the grammar is enforced), a schema with a
    // pattern and length limits on one string compiles, and `max_completion_tokens` is honoured (without it the
    // model stops at 256 tokens).
    structuredOutput: ['json_schema', 'json_object', 'none'],
    // No reasoning control: the model does not reason.
    reasoning: null,
    paidOnly: false,
    source: page('mistral-small-3.1-24b-instruct'),
    verifiedOn: '2026-12-04',
    // The input schema lists top_p (0 to 2) and top_k (1 to 50); both validated live (7 and 999 refused, 5006).
    samplingParameters: ['temperature', 'top_p', 'top_k'],
    // The model card recommends temperature 0.15 (Workers AI's own default). On the vision benchmark (10 differences
    // × 5 runs, 2026-12-04) 0.15 and 0 were alike: 50/50 schema-valid each, latency p50 3.2 vs 3.5 s, p95 4.9 s
    // each, output tokens p95 184 vs 205; the severity was the same in all 5 runs for 8 vs 9 of 10 differences.
    sampling: { temperature: 0.15, source: 'https://huggingface.co/mistralai/Mistral-Small-3.1-24B-Instruct-2503' },
    price: { inputPerMTok: 0.351, outputPerMTok: 0.555 },
  },
  '@cf/thinkingmachines/inkling-2-small': {
    id: '@cf/thinkingmachines/inkling-2-small',
    family: 'inkling',
    contextTokens: 0,
    imageInput: null,
    structuredOutput: [],
    reasoning: null,
    paidOnly: true,
    source: page('inkling-2-small'),
    verifiedOn: '',
    unverified: true,
  },
};

/** Model families by name fragment, for models outside the table. */
const FAMILY_FRAGMENTS: [RegExp, string][] = [
  [/gemma|gemini/i, 'gemma'],
  [/qwen|qwq/i, 'qwen'],
  [/glm|zai-org/i, 'glm'],
  [/deepseek/i, 'deepseek'],
  [/llama|meta-llama/i, 'llama'],
  [/mistral|mixtral/i, 'mistral'],
  [/gpt|openai|o[134]-/i, 'openai'],
  [/inkling|thinkingmachines/i, 'inkling'],
];

/** The family a model belongs to: from the table, else from its name, else the id itself. */
export function modelFamily(id: string): string {
  const documented = DOCUMENTED_MODELS[id];
  if (documented) return documented.family;
  for (const [re, family] of FAMILY_FRAGMENTS) if (re.test(id)) return family;
  return id;
}

/** Efforts a model accepts. A model without documented reasoning control accepts only `none` (nothing is sent). */
export function effortsFor(id: string): readonly string[] {
  return DOCUMENTED_MODELS[id]?.reasoning?.values ?? ['none'];
}

/**
 * MODEL-017: the sampling fields a model accepts. Undocumented models get the chat-completions protocol's own
 * (`temperature`, `top_p`); `top_k` only where the catalogue records it.
 */
export function samplingParametersFor(id: string): readonly SamplingParameter[] {
  return DOCUMENTED_MODELS[id]?.samplingParameters ?? ['temperature', 'top_p'];
}

/** MODEL-017: the default sampling of a model: its catalogue recommendation, else temperature 0. */
export function defaultSamplingFor(id: string): { temperature: number; topP?: number; topK?: number } {
  const s = DOCUMENTED_MODELS[id]?.sampling;
  return { temperature: s?.temperature ?? 0, ...(s?.topP === undefined ? {} : { topP: s.topP }), ...(s?.topK === undefined ? {} : { topK: s.topK }) };
}

/** Structured-output modes a model accepts. Undocumented models get JSON mode at most. */
export function structuredModesFor(id: string): readonly StructuredMode[] {
  return DOCUMENTED_MODELS[id]?.structuredOutput ?? ['json_object', 'none'];
}
