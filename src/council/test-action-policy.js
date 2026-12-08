import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCouncilAction } from './action-policy.js';

const claim = { id: 'c1', kind: 'supplied', source_refs: ['s1'], supported: true };
const basis = { reason: 'Customer retention supports recurring value.', claim_ids: ['c1'] };
const question = {
  question: 'What fraction of customers renew?',
  evidence_needed: 'Customer cohort renewal table',
  if_positive: 'Continue investment review',
  if_negative: 'Reject the recurring-value hypothesis',
  positive_action: 'advance_diligence', negative_action: 'pass',
};
const input = {
  assessment_valid: true, claims: [claim], investment_case: basis,
  rejection: null, questions: [question],
  readiness: { evidence: false, terms: false, personal_context: false },
};

test('adjacent score bands cannot erase worthwhile diligence', () => {
  for (const score of [27, 38, 39, 50]) {
    const action = resolveCouncilAction({ ...input, score });
    assert.equal(action.code, 'investigate');
    assert.deepEqual(action.questions, [question]);
    assert.equal(action.reason, basis.reason);
  }
});
test('supported binding rejection wins over open questions', () => {
  const action = resolveCouncilAction({ ...input, rejection: { ...basis, binding: true } });
  assert.equal(action.code, 'pass');
  assert.deepEqual(action.questions, [question]);
});
test('missing evidence and assumptions cannot establish rejection', () => {
  for (const kind of ['unknown', 'assumption']) {
    const action = resolveCouncilAction({ ...input, claims: [{ ...claim, kind }], rejection: { ...basis, binding: true } });
    assert.equal(action.code, 'incomplete');
  }
});
test('unknown claim references fail closed', () => {
  assert.equal(resolveCouncilAction({ ...input, claims: [] }).code, 'incomplete');
});
test('invalid assessment is not an investment pass', () => {
  assert.equal(resolveCouncilAction({ ...input, assessment_valid: false, rejection: { ...basis, binding: true } }).code, 'incomplete');
});
test('readiness requires evidence, terms and real personal context', () => {
  const candidate = { ...input, questions: [], readiness: { evidence: true, terms: true, personal_context: true } };
  assert.equal(resolveCouncilAction(candidate).code, 'review');
  assert.equal(resolveCouncilAction({ ...candidate, readiness: { ...candidate.readiness, personal_context: false } }).code, 'incomplete');
});
test('generic uncertainty is not worthwhile diligence', () => {
  assert.equal(resolveCouncilAction({ ...input, questions: [{ question: 'More information?' }] }).code, 'incomplete');
});
test('missing structured actions or identical branches do not make a decision-changing question', () => {
  for (const patch of [{ positive_action: undefined },
    { positive_action: 'raise_score', negative_action: 'lower_score' },
    { negative_action: 'advance_diligence' },
    { if_positive: 'Continue review', if_negative: 'Continue review' }]) {
    assert.equal(resolveCouncilAction({ ...input, questions: [{ ...question, ...patch }] }).code, 'incomplete');
  }
});
test('resolver does not mutate input or user decisions', () => {
  const original = JSON.stringify(input);
  const result = resolveCouncilAction(input);
  assert.equal(JSON.stringify(input), original);
  assert.equal(Object.hasOwn(result, 'investment_decision'), false);
});
