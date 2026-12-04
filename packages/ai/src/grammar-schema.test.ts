import { describe, expect, it } from 'vitest';
import { ClassificationModelOutput, IntentLinkModelOutput, IntentModelOutput, VisualModelOutput } from '@yomorai/schemas';
import { z } from 'zod';
import { compilableSchema, grammarProblems } from './grammar-schema.ts';
import { responseSchema } from './structured.ts';

/** Accepts `value` under the projected schema's string constraints (pattern, length) at one pointer. */
function stringAccepts(node: Record<string, unknown>, value: string): boolean {
  if (typeof node.pattern === 'string' && !new RegExp(node.pattern, 'u').test(value)) return false;
  if (typeof node.minLength === 'number' && value.length < node.minLength) return false;
  if (typeof node.maxLength === 'number' && value.length > node.maxLength) return false;
  return true;
}

describe('reply schema projection', () => {
  it('[MODEL-018] every reply schema a call site sends compiles under xgrammar, and the gemma refusal is reproduced without the projection', () => {
    for (const [site, schema] of Object.entries({ intent: IntentModelOutput, visual: VisualModelOutput, classify: ClassificationModelOutput, intent_link: IntentLinkModelOutput })) {
      expect(grammarProblems(responseSchema(site, schema).schema), site).toEqual([]);
    }
    const raw = z.toJSONSchema(VisualModelOutput, { unrepresentable: 'any' });
    expect(grammarProblems(raw)).toContainEqual({ path: '#/properties/descriptions/items/properties/observationId', problem: 'pattern with minLength/maxLength' });
  });

  it('[MODEL-018] a folded id pattern accepts exactly the ids the full schema accepts', () => {
    const raw = z.toJSONSchema(ClassificationModelOutput, { unrepresentable: 'any' }) as unknown as {
      properties: { proposals: { items: { properties: { observationId: Record<string, unknown> } } } };
    };
    const sent = compilableSchema(raw as unknown as Record<string, unknown>) as unknown as typeof raw;
    const before = raw.properties.proposals.items.properties.observationId;
    const after = sent.properties.proposals.items.properties.observationId;
    for (const id of ['', 'O-001', 'a.b:c_d', 'O 001', 'é', 'x'.repeat(64), 'x'.repeat(65)]) {
      expect(stringAccepts(after, id), id).toBe(stringAccepts(before, id));
    }
  });

  it('[MODEL-018] an untyped node is projected like a typed one: string, number, array and object keywords xgrammar refuses are dropped or folded', () => {
    // zod's `unrepresentable: 'any'` and hand-written schemas give nodes without `type` that still carry constraints.
    const schema = {
      type: 'object',
      properties: {
        id: { pattern: '^[a-z]+$', minLength: 1, maxLength: 8 },
        free: { pattern: '^(a|b)+$', maxLength: 4 },
        when: { format: 'starts_with' },
        n: { multipleOf: 2 },
        list: { uniqueItems: true, minContains: 1 },
        map: { propertyNames: { pattern: '^x' }, properties: { x: { type: 'string' } } },
      },
    };
    expect(grammarProblems(schema).map((p) => p.path)).toEqual(
      expect.arrayContaining(['#/properties/id', '#/properties/free', '#/properties/when', '#/properties/n', '#/properties/list', '#/properties/map']),
    );
    const sent = compilableSchema(schema) as { properties: Record<string, Record<string, unknown>> };
    expect(grammarProblems(sent)).toEqual([]);
    expect(sent.properties.id).toEqual({ pattern: '^[a-z]{1,8}$' });
    expect(sent.properties.free).toEqual({ pattern: '^(a|b)+$' });
    expect(sent.properties.when).toEqual({});
    expect(sent.properties.n).toEqual({});
    expect(sent.properties.list).toEqual({});
    expect(sent.properties.map).toEqual({ properties: { x: { type: 'string' } } });
    // Only widened: every id the full node accepts is still accepted.
    for (const id of ['', 'a', 'abcdefgh', 'abcdefghi', 'A']) if (stringAccepts(schema.properties.id, id)) expect(stringAccepts(sent.properties.id!, id), id).toBe(true);
  });
});
