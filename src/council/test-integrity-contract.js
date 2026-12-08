import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { capturedResearchSources, hostSources, validateIntegrity } from './integrity-contract.js';
import { frozenResearchStage, runValidatedStage } from './evaluate.js';
import { councilFollowupEvaluate } from './followup.js';
import { sourcePassages } from './source-passages.js';
import { buildDecisionContract, buildSemanticReviewContext, validateSemanticReview, actionResponse } from './evaluation-reliability.js';

const reviewAssessment = { dimension_scores: [{ name: 'Domain match', rationale: 'It is services, so it cannot fit.' }] };
const decisionContract = buildDecisionContract({ lens: { rubric: { total_points: 50 }, theses: [{ belief: 'Services can qualify.' }], kill: {} }, deal: { round: 'Seed' }, calibration: { examples: [] } });
const finding = {
  severity: 'blocking', category: 'dimension_boundary',
  target_path: '/dimension_scores/0/rationale', target_text: 'It is services, so it cannot fit.',
  evidence_refs: ['contract:interpretation', 'contract:theses'],
  discrepancy: 'Services are allowed by the active thesis; business type is being substituted for outcome alignment.',
  consequence: 'Domain match is lowered for a different dimension.',
};
test('semantic review receives the same complete decision contract and attributed debate', () => {
  const context = JSON.parse(buildSemanticReviewContext({ decisionContract, sources: [moneySource], assessment: reviewAssessment, debate: { bull: { key_argument: 'Hypothesis, not fact' } } }));
  assert.deepEqual(context.decision_contract, decisionContract);
  assert.equal(context.decision_contract.stage, 'Seed');
  assert.deepEqual(context.decision_contract.rubric, { total_points: 50 });
  assert.match(context.decision_contract.interpretation, /3.*4.*5/s);
  assert.equal(context.debate.bull.key_argument, 'Hypothesis, not fact');
});
test('material findings block; editorial suggestions do not become investment failures', () => {
  const options = { assessment: reviewAssessment, sources: [], decisionContract };
  assert.throws(() => validateSemanticReview({ issues: [finding] }, options), /Assessment incomplete: grounding review/);
  const advisory = { ...finding, severity: 'advisory', category: 'editorial', discrepancy: 'Shorter phrasing would read better.', consequence: 'Readability only; no change to facts, ratings or action.' };
  assert.equal(validateSemanticReview({ issues: [advisory] }, options).issues.length, 1);
  assert.throws(() => validateSemanticReview({ issues: [{ ...finding, severity: 'advisory' }] }, options), /material category/);
  assert.deepEqual(validateSemanticReview({ issues: [] }, options), { issues: [] });
});
test('unlocated, invented-reference and contradictory review findings fail closed', () => {
  const options = { assessment: reviewAssessment, sources: [], decisionContract };
  for (const change of [{ target_path: '/missing' }, { target_text: 'invented quote' }, { evidence_refs: ['invented'] }, { discrepancy: 'Not an issue; the numbers are correctly typed.' }]) {
    assert.throws(() => validateSemanticReview({ issues: [{ ...finding, ...change }] }, options), /Assessment incomplete/);
  }
});
test('response drafts follow host action instead of a conflicting model draft or score band', () => {
  const action = { code: 'investigate', questions: [{ question: 'What is customer retention?' }] };
  const response = actionResponse(action);
  assert.match(response.email, /What is customer retention/);
  assert.doesNotMatch(response.email, /passing|35|Fund/);
  assert.match(actionResponse({ code: 'pass' }).email, /passing/);
  assert.equal(actionResponse({ code: 'incomplete' }).email, '');
  assert.match(actionResponse({ code: 'review' }).email, /not a commitment/);
});

function moneyFixture() {
  return { dimension_scores: [{ name: 'Capital efficiency', quality_likert: 3 }], evidence_assessments: [], integrity: {
    unscorable_dimensions: [],
    claims: [{ id: 'capacity', kind: 'supplied', text: 'SPV capacity $500k.', monetary: [{ kind: 'spv_capacity', amount: 500000, currency: 'USD' }],
      scope: { subject: 'SPV', metric: 'capacity', period: null, unit: 'USD' },
      source_refs: ['terms'], passages: [{ source_id: 'terms', quote: 'SPV capacity $500k.' }] }],
    rationales: [{ name: 'Capital efficiency', claim_ids: ['capacity'], mechanism: 'Capacity alone does not establish company capital needs.' }],
    investment_case: { reason: 'Review the offering terms.', claim_ids: ['capacity'] },
    rejection: { binding: false, reason: '', claim_ids: [] },
    questions: [{ question: 'What is the individual minimum?', evidence_needed: 'Subscription terms', if_positive: 'Review affordability', if_negative: 'Pass if unaffordable', positive_action: 'advance_diligence', negative_action: 'pass' }],
    readiness: { evidence: false, terms: false },
  } };
}
const moneySource = { id: 'terms', kind: 'supplied', text: 'SPV capacity $500k.', monetary: [{ kind: 'spv_capacity', amount: 500000, currency: 'USD' }] };

test('live passage IDs survive the full integrity validator with host-owned citations', () => {
  const data = moneyFixture();
  const claim = data.integrity.claims[0];
  delete claim.source_refs; delete claim.passages;
  claim.passage_ids = [sourcePassages([moneySource])[0].id];
  const result = validateIntegrity(data, [moneySource]);
  assert.equal(result.next_action.code, 'investigate');
  assert.equal(result.integrity.claims[0].passages[0].quote, moneySource.text);
  claim.passage_ids = ['p:unknown:0-1'];
  assert.throws(() => validateIntegrity(data, [moneySource]), /unknown or stale/);
});

test('the shared registry preserves investor criteria without inventing personal context', () => {
  const sources = hostSources({ company: 'Fixture' }, { theses: [{ name: 'Physical world' }],
    gpTiers: { tiers: [{ tier: 1, gps: [{ name: 'Example GP', deals: 28 }] }], direct: [{ name: 'Private holding' }] } });
  assert.equal(sources.find(s => s.id === 'config:theses').authority, 'investor_configuration');
  assert.match(sources.find(s => s.id === 'config:gp_tiers').text, /Example GP/);
  assert.doesNotMatch(JSON.stringify(sources), /Private holding/);
  assert.equal(sources.some(s => s.kind === 'verified'), false);
  assert.deepEqual(hostSources({ company: 'Fixture' }).map(s => s.id), ['deal:fields']);
});

test('candidate repair receives its rejected response while legacy prompts stay unchanged', async () => {
  for (const candidate of [false, true]) {
    const requests = [];
    const runtime = { primary: { runSession: async request => {
      requests.push(request);
      return { structuredOutput: { id: requests.length === 1 ? 'wrong-claim' : 'correct-claim' } };
    } }, currentMode: 'api_key', observedStages: [] };
    const request = { prompt: 'STAGE: calibrator', outputFormat: { schema: { properties: candidate ? { integrity: {} } : {} } } };
    const result = await runValidatedStage('calibrator', request, runtime, data => {
      if (data.id === 'wrong-claim') throw new Error('Invalid claim');
      return data;
    });
    assert.equal(result.outcome.data.id, 'correct-claim');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].prompt.includes('"id":"wrong-claim"'), candidate);
    assert.equal(result.rejectedAttempts.length, 1);
  }
});

test('typed monetary facts survive validation without becoming personal checks', () => {
  const result = validateIntegrity(moneyFixture(), [moneySource]);
  assert.equal(result.next_action.code, 'investigate');
  assert.deepEqual(result.integrity_sources[0].monetary, moneySource.monetary);
});

test('claim cannot change host money role or currency', () => {
  for (const patch of [{ kind: 'intended_personal_check' }, { currency: 'CAD' }]) {
    const data = moneyFixture();
    Object.assign(data.integrity.claims[0].monetary[0], patch);
    assert.throws(() => validateIntegrity(data, [moneySource]), /host monetary role or currency/);
  }
});

test('action prose cannot turn correctly typed capacity into a personal check', () => {
  const data = moneyFixture();
  data.integrity.investment_case.reason = 'Intended personal check $500k.';
  assert.throws(() => validateIntegrity(data, [moneySource]), /Monetary action\/rationale mismatch/);
});

test('captured tool evidence needs an exact receipt and remains reported', () => {
  const text = 'Search reports that the product has three deployments.';
  const contentHash = createHash('sha256').update(text).digest('hex');
  const result = { capturedSources: [{ text, contentHash }], retrieval: { calls: [{ contentHash, status: 'retrieved',
    contentKind: 'sdk_tool_output_not_original_document', sources: [{ url: 'https://example.com' }] }] } };
  const [source] = capturedResearchSources(result);
  assert.equal(source.kind, 'reported');
  assert.equal(source.text, text);
  assert.throws(() => capturedResearchSources({ ...result, retrieval: { calls: [] } }), /does not match/);
  assert.throws(() => capturedResearchSources({ ...result, capturedSources: [{ text: 'invented', contentHash }] }), /does not match/);
});

test('generated research prose is not registered as factual evidence', () => {
  assert.deepEqual(capturedResearchSources({ structuredOutput: { evidence: ['Verified: fabricated facts'] } }), []);
});

test('frozen research preserves and revalidates captured receipts', () => {
  const text = 'Attributed search evidence';
  const contentHash = createHash('sha256').update(text).digest('hex');
  const snapshot = { evidence: [], team_dossier: '', company_context: '', capturedSources: [{ text, contentHash }],
    retrieval: { calls: [{ contentHash, status: 'retrieved' }] } };
  assert.equal(capturedResearchSources(frozenResearchStage(snapshot).result)[0].text, text);
  snapshot.capturedSources[0].text = 'Changed text';
  assert.throws(() => capturedResearchSources(frozenResearchStage(snapshot).result), /receipt/);
});

test('legacy follow-up cannot overwrite a versioned action or make a paid request', async () => {
  await assert.rejects(councilFollowupEvaluate({ baseEvaluation: { id: 1,
    council_transaction_assessment: { action_policy_version: 1 } }, answers: [] }), /use Update assessment/);
});

test('missing claim scope and unscorable dimensions fail closed without changing arithmetic', () => {
  const data = moneyFixture();
  delete data.integrity.claims[0].scope;
  assert.throws(() => validateIntegrity(data, [moneySource]), /scope/);
  const incomplete = moneyFixture();
  incomplete.integrity.unscorable_dimensions = ['Capital efficiency'];
  assert.throws(() => validateIntegrity(incomplete, [moneySource]), /unscorable dimensions/);
  assert.equal(incomplete.dimension_scores[0].quality_likert, 3);
});

test('portfolio neutrality is labeled not assessed, never silently personalized', () => {
  const data = moneyFixture();
  data.dimension_scores.push({ name: 'Portfolio construction fit', quality_likert: 3 });
  const result = validateIntegrity(data, [moneySource]);
  assert.equal(result.dimension_scores[1].quality_likert, 3);
  assert.equal(result.dimension_scores[1].not_assessed, true);
  assert.match(result.dimension_scores[1].rationale, /not action evidence/);
  data.dimension_scores[1].quality_likert = 4;
  assert.throws(() => validateIntegrity(data, [moneySource]), /neutral convention/);
});

test('a quote from a search summary cannot be promoted to a verified original', () => {
  const data = { dimension_scores: [{ name: 'Team', quality_likert: 3 }], evidence_assessments: [], integrity: {
    claims: [{ id: 'c1', kind: 'verified', text: 'Founder experience', source_refs: ['web:1'], passages: [{ source_id: 'web:1', quote: 'Founder experience' }] }],
    rationales: [{ name: 'Team', claim_ids: ['c1'], mechanism: 'Experience supports execution.' }],
  } };
  assert.throws(() => validateIntegrity(data, [{ id: 'web:1', text: 'Founder experience', kind: 'reported' }]), /reported/);
});
