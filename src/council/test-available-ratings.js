import test from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv';
import { nullableRatingSchema, validateAvailableRatings } from './available-ratings.js';
import { validateIntegrity } from './integrity-contract.js';
import { buildDecisionContract, INTERPRETATION, REVIEW_PRECISION } from './evaluation-reliability.js';
const rubric = { sections: [{ dimensions: [{ name: 'Source quality', scale: [1,5], anchors: {1:'Cold inbound, unknown referral'} }] }] };
const row = {name:'Source quality',likert:null,rationale:'No relationship context supplied.'};
test('unavailable debate ratings preserve the exact row without inventing a score',()=>{
 assert.deepEqual(validateAvailableRatings([row],rubric),['Source quality']);
 for(const rows of [[],[row,row],[{...row,name:'Invented'}],[{...row,likert:undefined}],[{...row,likert:'3'}]]) assert.throws(()=>validateAvailableRatings(rows,rubric));
 assert.deepEqual(validateAvailableRatings([{...row,likert:1}],rubric),[]);
});
test('candidate schema accepts null without mutating legacy schema',()=>{
 const base={type:'object',properties:{dimension_scores:{type:'array',items:{type:'object',properties:{likert:{type:'number',minimum:1,maximum:5}},required:['likert']}}}};
 const candidate=nullableRatingSchema(base,'likert');
 assert.equal(base.properties.dimension_scores.items.properties.likert.type,'number');
 const valid=new Ajv({strict:false}).compile(candidate);
 assert.equal(valid({dimension_scores:[{likert:null}]}),true);
 assert.equal(valid({dimension_scores:[{likert:0}]}),false);
});
test('null calibration rating produces typed incomplete, never a fabricated default',()=>{
 const data={dimension_scores:[{name:'Source quality',quality_likert:null,rationale:'Unavailable'}],integrity:{claims:[],unscorable_dimensions:[]}};
 const decisionContract=buildDecisionContract({lens:{rubric}});
 assert.throws(()=>validateIntegrity(data,[],{decisionContract}),e=>e.assessment_state?.score===null && e.assessment_state?.unscorable_dimensions.includes('Source quality'));
 assert.equal(data.dimension_scores[0].quality_likert,null);
});
test('policy explicitly resolves source availability and reviewer scope without changing rubric',()=>{
 const before=structuredClone(rubric); buildDecisionContract({lens:{rubric}});
 assert.deepEqual(rubric,before);
 assert.match(INTERPRETATION,/missing context remains unscorable/);
 assert.match(INTERPRETATION,/unresolved CAUSAL link/);
 assert.match(REVIEW_PRECISION,/confirmed nonbinding order is real/);
 assert.match(REVIEW_PRECISION,/retained\s+counterevidence/);
});
