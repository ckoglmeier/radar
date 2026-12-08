import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { SEMANTIC_REVIEW_SCHEMA, buildDecisionContract, buildSemanticReviewContext, validateSemanticReview } from './evaluation-reliability.js';
import { compactReviewAssessment } from './source-passages.js';

const contract = buildDecisionContract({ lens: { rubric: { total_points: 50 } } });
const assessment = { transaction_assessment: {
  recommendation: 'Investigate', next_action: { code: 'investigate' },
  model_action_proposal: { recommendation: 'defer', gated_reason: 'Superseded proposal.' },
  integrity_sources: [{ text: 'private duplicate source' }],
}, memo: { summary: 'Ask for a binding agreement.', evidence: 'An LOI suffices.' } };
const issue = { severity: 'blocking', category: 'action_consistency',
  target_path: '/memo/evidence', target_text: 'An LOI suffices.', evidence_refs: ['contract:interpretation'],
  discrepancy: 'An LOI does not establish the binding agreement requested.', consequence: 'The positive branch accepts evidence that does not meet its test.' };

test('native schema encodes severity/category pairing; preserves real material blocks', () => {
  const valid = new Ajv({ strict: false }).compile(SEMANTIC_REVIEW_SCHEMA);
  for (const category of ['unsupported_fact','contradiction','monetary_role','missing_evidence_penalty','dimension_boundary','action_consistency','editorial']) {
    for (const severity of ['blocking','advisory']) {
      assert.equal(valid({ issues: [{ ...issue, category, severity }] }),
        category === 'editorial' ? severity === 'advisory' : severity === 'blocking', `${category}/${severity}`);
    }
  }
  assert.equal(valid({ issues: [] }), true);
});

test('review view excludes superseded proposals without mutating provenance or canonical actions', () => {
  const before = structuredClone(assessment);
  const context = JSON.parse(buildSemanticReviewContext({ decisionContract: contract, sources: [], assessment }));
  assert.equal(context.assessment.transaction_assessment.model_action_proposal, undefined);
  assert.equal(context.assessment.transaction_assessment.integrity_sources, undefined);
  assert.equal(context.assessment.transaction_assessment.next_action.code, 'investigate');
  assert.deepEqual(assessment, before);
  const compact = compactReviewAssessment({ ...assessment, integrity: { claims: [] }, model_action_proposal: { recommendation: 'pass' } });
  assert.equal(compact.model_action_proposal, undefined);
  assert.equal(compact.transaction_assessment.model_action_proposal, undefined);
});

test('captured reviewer failure classes fail closed with safe typed incomplete state', () => {
  const options = { decisionContract: contract, sources: [], assessment };
  for (const [finding, reason] of [
    [issue, 'review_blocked'],
    [{ ...issue, severity: 'advisory' }, 'review_contract_invalid'],
    [{ ...issue, target_path: '/transaction_assessment/model_action_proposal/recommendation', target_text: 'defer' }, 'review_contract_invalid'],
  ]) {
    assert.throws(() => validateSemanticReview({ issues: [finding] }, options), error => {
      assert.equal(error.code, 'ASSESSMENT_INCOMPLETE');
      assert.equal(error.assessment_state.score, null);
      assert.equal(error.assessment_state.publication_status, 'blocked');
      assert.equal(error.assessment_state.incomplete_reason, reason);
      assert.equal(error.assessment_state.next_action.code, 'incomplete');
      assert.doesNotMatch(error.assessment_state.analytical_next_step, /LOI|Superseded|defer/);
      return true;
    });
  }
  // A real contradiction in canonical fields is still reviewable.
  assert.throws(() => validateSemanticReview({ issues: [{ ...issue,
    target_path: '/transaction_assessment/recommendation', target_text: 'Investigate' }] }, options), /grounding review/);
});
