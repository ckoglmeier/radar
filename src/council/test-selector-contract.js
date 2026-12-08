import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { integritySchema } from './integrity-contract.js';
import { sourcePassages, bindClaimPassages } from './source-passages.js';
import { buildDecisionContract, buildSemanticReviewContext, buildSemanticReviewSchema,
  reviewTargets, validateSemanticReview, INTERPRETATION, REVIEW_PRECISION } from './evaluation-reliability.js';

const sources = [{ id: 'doc:1', text: 'An LOI is non-binding. Funding purposes are listed, not allocation amounts.', kind: 'supplied' }];
const base = { type: 'object', required: ['evidence_assessments'], properties: { evidence_assessments: {
  type: 'array', items: { type: 'object', properties: {}, required: [] } } } };
const contract = buildDecisionContract({ lens: { rubric: { sections: [] } } });
const assessment = { memo: { proof: 'An LOI proves a binding contract.', allocation: 'No allocation split was supplied.' },
  integrity: { claims: [], underwriting: { next_proof: 'Obtain a paid evaluation.' } } };
const options = { decisionContract: contract, sources, assessment };
const target = () => reviewTargets(assessment).find(t=>t.path==='/memo/proof');
const finding = () => ({ target_id: target().id, severity: 'blocking', category: 'action_consistency',
  evidence_refs: ['contract:interpretation'], discrepancy: 'An LOI cannot establish a binding agreement.',
  consequence: 'The requested proof does not test the positive branch.' });

test('live citation schema enumerates exact registry IDs without mutating shared schemas', () => {
  const before = structuredClone(base), ids = sourcePassages(sources).map(p=>p.id);
  const schema = integritySchema(base, sources);
  const selection = schema.properties.integrity.properties.claims.items.properties.passage_ids;
  assert.deepEqual(selection.items.enum, ids);
  const valid = new Ajv({ strict: false }).compile(selection);
  assert(valid(ids)); assert(!valid(['p:invented:0-100'])); assert(!valid([ids[0],ids[0]]));
  assert.deepEqual(base, before);
  const other = integritySchema(base, [{ ...sources[0], text: 'Other source.' }]);
  assert.notDeepEqual(other.properties.integrity.properties.claims.items.properties.passage_ids.items.enum, ids);
  assert.deepEqual(selection.items.enum, ids);
});

test('host reports every bad citation in one repair and never guesses replacements', () => {
  const draft = { integrity: { claims: [{ id: 'a', passage_ids: ['bad-one'] }, { id: 'b', passage_ids: ['bad-two'] }] } };
  const before = structuredClone(draft);
  assert.throws(()=>bindClaimPassages(draft,sources), e=>/bad-one/.test(e.message)&&/bad-two/.test(e.message));
  assert.deepEqual(draft,before);
});

test('review selects stable exact scalar targets, not invented pointers or copied arrays', () => {
  const context = JSON.parse(buildSemanticReviewContext(options));
  assert.deepEqual(context.review_targets, reviewTargets(assessment));
  assert(context.review_targets.every(t=>['string','number','boolean'].includes(typeof t.value)));
  const valid = new Ajv({strict:false}).compile(buildSemanticReviewSchema(options));
  assert(valid({issues:[finding()]}));
  assert(!valid({issues:[{...finding(),target_id:'invented'}]}));
  assert(!valid({issues:[{...finding(),target_path:'/assessment/memo/proof'}]}));
  assert(!valid({issues:[{...finding(),evidence_refs:['p:invented']}]}));
  const old = target().id;
  assert(!reviewTargets({...assessment,memo:{proof:'changed'}}).some(t=>t.id===old));
});

test('valid selectors bind to canonical paths; genuine blocks remain blocked', () => {
  assert.throws(()=>validateSemanticReview({issues:[finding()]},options), e=>{
    assert.equal(e.assessment_state.incomplete_reason,'review_blocked');
    assert.match(e.message,/\/memo\/proof/); assert.match(e.message,/An LOI proves/); return true;
  });
  assert.throws(()=>validateSemanticReview({issues:[{...finding(),target_id:'stale'}]},options), /invalid grounding review/);
  assert.throws(()=>validateSemanticReview({issues:[{...finding(),target_text:'injected'}]},options), /invalid grounding review/);
  const advisory = {...finding(),severity:'advisory',category:'editorial',discrepancy:'Wording could be shorter.'};
  const normalized = validateSemanticReview({issues:[advisory]}, options);
  assert.equal(normalized.issues[0].target_path,'/memo/proof');
  assert.equal(normalized.issues[0].target_text,assessment.memo.proof);
  assert.equal(normalized.issues[0].target_id,undefined);
});

test('precision/boundary instructions distinguish tests from facts without changing rubric', () => {
  const rubric = { sections: [{dimensions:[{name:'Domain match',weight:7,anchors:{5:'Custom mandate'}}]}] };
  const custom = buildDecisionContract({lens:{rubric}});
  assert.deepEqual(custom.rubric,rubric);
  assert.match(INTERPRETATION,/custom rubric anchors take priority/);
  assert.match(INTERPRETATION,/does not require AI/);
  assert.match(INTERPRETATION,/causal path/);
  assert.match(REVIEW_PRECISION,/allocation split/);
  assert.match(REVIEW_PRECISION,/proposed test/);
  assert.match(REVIEW_PRECISION,/unavailable answer/);
  assert.match(REVIEW_PRECISION,/ACTION-LEVEL CHECK/);
  assert.match(REVIEW_PRECISION,/signed PO can support advancing customer diligence/);
  assert.match(REVIEW_PRECISION,/cannot establish.*\nconversion of all negotiations/);
  assert.match(REVIEW_PRECISION,/Missing evidence alone still cannot justify\npass/);
  assert.match(INTERPRETATION,/A list of data\/IP\/learning words is not a loop/);
  assert.match(INTERPRETATION,/Physics or proprietary data is not automatically hard to replicate/);
  assert.match(INTERPRETATION,/Generic employer\nadministration/);
  assert.equal(custom.version,7);
});
