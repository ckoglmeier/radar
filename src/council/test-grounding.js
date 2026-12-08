import test from 'node:test';
import assert from 'node:assert/strict';
import { validateGrounding } from './grounding.js';

const sources = [{ id: 'deck:1', text: 'The SPV has capacity for $500,000. Customer renewal is 80%.' }];
const claim = { id: 'c1', kind: 'supplied', text: 'Customer renewal is 80%.', source_refs: ['deck:1'],
  passages: [{ source_id: 'deck:1', quote: 'Customer renewal is 80%.' }] };
const rationale = { name: 'Compounding structure', claim_ids: ['c1'], mechanism: 'Renewals retain customer value.' };
test('source-owned exact passages are structural evidence, not an entailment guarantee', () => {
  const result = validateGrounding({ sources, claims: [claim], rationales: [rationale] });
  assert.equal(result.valid, true);
  assert.equal(result.semantic_review_required, true);
});
test('fabricated source and quotation are rejected', () => {
  for (const passages of [[{ source_id: 'made-up', quote: 'Customer renewal is 80%.' }],
    [{ source_id: 'deck:1', quote: 'Qualification takes 2–5 years.' }]]) {
    assert.equal(validateGrounding({ sources, claims: [{ ...claim, passages }], rationales: [rationale] }).valid, false);
  }
});
test('unknown and assumed facts cannot support a rating', () => {
  for (const kind of ['unknown', 'assumption']) {
    assert.equal(validateGrounding({ sources, claims: [{ ...claim, kind }], rationales: [rationale] }).valid, false);
  }
});
test('duplicate penalties need distinct causal mechanisms', () => {
  assert.equal(validateGrounding({ sources, claims: [claim], rationales: [rationale,
    { ...rationale, name: 'Domain match' }] }).valid, false);
});
test('a missing claim is never implicitly supported', () => {
  assert.equal(validateGrounding({ sources, claims: [], rationales: [rationale] }).valid, false);
});
test('duplicate source IDs and claim IDs fail closed', () => {
  assert.equal(validateGrounding({ sources: [...sources, ...sources], claims: [claim], rationales: [rationale] }).valid, false);
  assert.equal(validateGrounding({ sources, claims: [claim, claim], rationales: [rationale] }).valid, false);
});
