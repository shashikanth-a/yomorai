/**
 * The reply schema as a constrained-decoding engine can compile it (MODEL-018).
 *
 * `json_schema` replies are produced by a grammar compiled from the schema we send. Workers AI compiles
 * it with xgrammar, which refuses some keyword combinations outright: `@cf/google/gemma-4-26b-a4b-it`
 * answered HTTP 400, error 8007, "constraints pattern, minLength/maxLength cannot be enforced together"
 * for every id field. The combinations are the ones vLLM's xgrammar backend refuses before compiling
 * (`has_xgrammar_unsupported_json_features`, vllm/v1/structured_output/backend_xgrammar.py), each with an
 * xgrammar tracking issue: pattern or format with minLength/maxLength (#966, #749), a format xgrammar
 * does not know (#967), multipleOf (xgrammar#670 ignores it), uniqueItems/contains/minContains/maxContains
 * (#968), propertyNames with properties, patternProperties, unevaluatedProperties or length bounds (#958,
 * #959, #960, #961), patternProperties with properties or more than one pattern (#964, #965), and allOf
 * with more than one branch (#937).
 *
 * `compilableSchema` is the projection SENT to a model: it only ever drops or folds constraints, so every
 * reply the full schema accepts is still accepted by the projection, and every reply is still validated
 * by the full zod schema afterwards (MODEL-003). Nothing a model returns is trusted more because of it.
 */

/** String formats xgrammar compiles (xgrammar `json_schema_converter.cc`; vLLM `STRING_SUPPORTED_FORMATS`). */
export const GRAMMAR_FORMATS: ReadonlySet<string> = new Set([
  'email',
  'date',
  'time',
  'date-time',
  'duration',
  'ipv4',
  'ipv6',
  'hostname',
  'uuid',
  'uri',
  'uri-reference',
  'uri-template',
  'json-pointer',
  'relative-json-pointer',
]);

type Node = Record<string, unknown>;

export interface GrammarProblem {
  /** JSON pointer of the subschema. */
  path: string;
  problem: string;
}

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);
const typesOf = (n: Node): Set<string> => new Set(typeof n.type === 'string' ? [n.type] : Array.isArray(n.type) ? n.type.filter((t): t is string => typeof t === 'string') : []);
const hasLength = (n: Node) => 'minLength' in n || 'maxLength' in n;
/**
 * Whether a node's keywords for `kind` values apply: it has that type, or no type at all. An untyped node (zod's
 * `unrepresentable: 'any'`, or `{}` with keywords) constrains every value its keywords are about, and xgrammar refuses
 * the same keyword combinations there.
 */
const appliesTo = (types: Set<string>, ...kinds: string[]): boolean => types.size === 0 || kinds.some((k) => types.has(k));

/** Keywords whose value is one subschema, a list of subschemas, or a map of name to subschema. */
const ONE = ['items', 'additionalProperties', 'not', 'propertyNames', 'contains', 'if', 'then', 'else', 'unevaluatedProperties', 'unevaluatedItems'] as const;
const LIST = ['anyOf', 'oneOf', 'allOf', 'prefixItems'] as const;
const MAP = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'] as const;

/** Every subschema of a node, with its pointer; keyword-shaped property names are never mistaken for keywords. */
function children(n: Node, path: string): [Node, string][] {
  const out: [Node, string][] = [];
  for (const k of ONE) if (isNode(n[k])) out.push([n[k] as Node, path + '/' + k]);
  for (const k of LIST) if (Array.isArray(n[k])) (n[k] as unknown[]).forEach((c, i) => isNode(c) && out.push([c, path + '/' + k + '/' + i]));
  if (Array.isArray(n.items)) (n.items as unknown[]).forEach((c, i) => isNode(c) && out.push([c, path + '/items/' + i]));
  for (const k of MAP) if (isNode(n[k])) for (const [name, c] of Object.entries(n[k] as Node)) if (isNode(c)) out.push([c, path + '/' + k + '/' + name]);
  return out;
}

/** What xgrammar refuses in one node, without its subschemas. */
function nodeProblems(n: Node): string[] {
  const types = typesOf(n);
  const out: string[] = [];
  if (appliesTo(types, 'integer', 'number') && 'multipleOf' in n) out.push('multipleOf');
  if (appliesTo(types, 'array')) for (const k of ['uniqueItems', 'contains', 'minContains', 'maxContains']) if (k in n) out.push(k);
  if (appliesTo(types, 'string') && typeof n.format === 'string' && !GRAMMAR_FORMATS.has(n.format)) out.push('format "' + n.format + '"');
  if (appliesTo(types, 'string') && ('pattern' in n || 'format' in n) && hasLength(n)) out.push(('pattern' in n ? 'pattern' : 'format') + ' with minLength/maxLength');
  if (appliesTo(types, 'object') && 'propertyNames' in n) {
    const names = n.propertyNames;
    if (isNode(names) && ('pattern' in names || 'format' in names) && hasLength(names)) out.push('propertyNames with a pattern and minLength/maxLength');
    if ('patternProperties' in n) out.push('propertyNames with patternProperties');
    if ('properties' in n) out.push('propertyNames with properties');
    if ('unevaluatedProperties' in n && n.unevaluatedProperties !== true) out.push('propertyNames with unevaluatedProperties');
  }
  if (appliesTo(types, 'object') && isNode(n.patternProperties)) {
    if ('properties' in n) out.push('patternProperties with properties');
    if (Object.keys(n.patternProperties).length > 1) out.push('more than one patternProperties pattern');
  }
  if (Array.isArray(n.allOf) && n.allOf.length >= 2) out.push('allOf with more than one branch');
  return out;
}

/** Every keyword combination in a JSON Schema that xgrammar refuses to compile, with where it is. */
export function grammarProblems(schema: unknown, path = '#'): GrammarProblem[] {
  if (!isNode(schema)) return [];
  return [...nodeProblems(schema).map((problem) => ({ path, problem })), ...children(schema, path).flatMap(([c, p]) => grammarProblems(c, p))];
}

/** `^[class]+$` or `^[class]*$`: a pattern whose length a bounded repetition can carry exactly. */
const SINGLE_CLASS = /^\^(\[(?:\\.|[^\]\\])+\]|\\[dw]|\.)([+*])\$$/;

/**
 * A pattern with the length bounds folded in (`^[a-z]+$`, 1..64 → `^[a-z]{1,64}$`), when the pattern is
 * a single repeated class; otherwise null and the bounds are dropped from what is sent.
 */
export function foldLength(pattern: string, minLength: number | undefined, maxLength: number | undefined): string | null {
  const m = SINGLE_CLASS.exec(pattern);
  if (!m) return null;
  const min = Math.max(m[2] === '+' ? 1 : 0, minLength ?? 0);
  if (maxLength !== undefined && maxLength < min) return null;
  return '^' + m[1] + '{' + min + ',' + (maxLength ?? '') + '}$';
}

function project(n: Node): Node {
  const out: Node = { ...n };
  for (const k of ONE) if (isNode(out[k])) out[k] = project(out[k] as Node);
  for (const k of LIST) if (Array.isArray(out[k])) out[k] = (out[k] as unknown[]).map((c) => (isNode(c) ? project(c) : c));
  if (Array.isArray(out.items)) out.items = (out.items as unknown[]).map((c) => (isNode(c) ? project(c) : c));
  for (const k of MAP) if (isNode(out[k])) out[k] = Object.fromEntries(Object.entries(out[k] as Node).map(([name, c]) => [name, isNode(c) ? project(c) : c]));

  const types = typesOf(out);
  if (appliesTo(types, 'string')) {
    if (typeof out.format === 'string' && !GRAMMAR_FORMATS.has(out.format)) delete out.format;
    if (hasLength(out) && ('pattern' in out || 'format' in out)) {
      const folded = typeof out.pattern === 'string' && !('format' in out) ? foldLength(out.pattern, out.minLength as number | undefined, out.maxLength as number | undefined) : null;
      if (folded) out.pattern = folded;
      delete out.minLength;
      delete out.maxLength;
    }
  }
  if (appliesTo(types, 'integer', 'number')) delete out.multipleOf;
  if (appliesTo(types, 'array')) for (const k of ['uniqueItems', 'contains', 'minContains', 'maxContains']) delete out[k];
  // Dropping a name constraint only widens what the grammar allows; zod still checks every name.
  if (appliesTo(types, 'object')) delete out.propertyNames;
  return out;
}

/**
 * The reply schema a model is sent (MODEL-018): the full JSON Schema with the constraints grammar
 * engines refuse dropped, or folded into the pattern where that is exact. It never narrows the schema.
 */
export function compilableSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return project(schema);
}
