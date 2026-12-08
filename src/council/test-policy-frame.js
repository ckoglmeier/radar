import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDecisionContract, validateDecisionFrame, incompleteAssessment } from './evaluation-reliability.js';
import { resolveCouncilAction } from './action-policy.js';
const lens={rubric:{sections:[{dimensions:[{name:'Source quality',anchors:{1:'Cold inbound',3:'Known GP',5:'Tier 1 GP lead (Mana/SCVC) or direct founder relationship'},max_points:2}]}]}};
const contract=buildDecisionContract({lens,deal:{company:'Example HoldCo'}});
const claims=[{id:'s',kind:'supplied',text:'Mana Ventures syndicate access',source_refs:['s1'],passages:[{quote:'Mana Ventures syndicate access'}]}];
const frame={source_context:{channel:'named_gp',name:'Mana Ventures',claim_ids:['s']},underwriting:{entity:'Example HoldCo',unit:'offered_company_interest',next_proof:'Fund a care-delivery pilot after acquisition close',existing_business_role:'Conditional acquired cash flow, not new subscription proof',claim_ids:['s']}};
test('named GP access is not company-round leadership; wrong rating fails rather than silently changing weights',()=>{
 assert.doesNotThrow(()=>validateDecisionFrame({...frame,claims},[{name:'Source quality',quality_likert:5}],contract));
 assert.throws(()=>validateDecisionFrame({...frame,claims},[{name:'Source quality',quality_likert:3}],contract),/Source quality/);
});
test('underwriting entity and next proof cannot silently change',()=>{
 assert.throws(()=>validateDecisionFrame({...frame,claims,underwriting:{...frame.underwriting,entity:'Acquisition Target'}},[],contract),/underwriting/);
 assert.throws(()=>validateDecisionFrame({...frame,claims,underwriting:{...frame.underwriting,next_proof:''}},[],contract),/underwriting/);
});
test('custom source anchors are not silently replaced by named-GP defaults',()=>{
 const custom=buildDecisionContract({lens:{rubric:{sections:[{dimensions:[{name:'Source quality',anchors:{5:'Direct cofounder relationship only'},max_points:2}]}]}},deal:{company:'Example HoldCo'}});
 assert.deepEqual(custom.source_policy.named_gp_channels,[]);
 assert.doesNotThrow(()=>validateDecisionFrame({...frame,claims},[{name:'Source quality',quality_likert:3}],custom));
});
test('named source needs cited relationship evidence; unknown does not become a neutral score',()=>{
 assert.throws(()=>validateDecisionFrame({...frame,claims:[{...claims[0],passages:[{quote:'Unrelated company'}]}]},[{name:'Source quality',quality_likert:5}],contract),/cited evidence/);
 assert.throws(()=>validateDecisionFrame({...frame,claims,source_context:{channel:'unknown',name:'',claim_ids:[]}},[{name:'Source quality',quality_likert:3}],contract),e=>e.assessment_state?.score===null);
 assert.throws(()=>validateDecisionFrame({...frame,claims,source_context:{...frame.source_context,channel:'warm_intro'}},[{name:'Source quality',quality_likert:3}],contract),/generic channel/);
});
test('missing source produces incomplete state and procedural next step without a score or pass',()=>{
 const error=incompleteAssessment(['Source quality']);
 assert.equal(error.assessment_state.publication_status,'blocked');
 assert.equal(error.assessment_state.score,null);
 assert.equal(error.assessment_state.next_action.code,'incomplete');
 assert.match(error.assessment_state.analytical_next_step,/Source quality/);
});
test('structured branch outcomes do not depend on an English verb allowlist',()=>{
 const q={question:'Are economics sustainable?',evidence_needed:'Cohort accounts',if_positive:'Underwrite gradual expansion.',if_negative:'The acquisition alone is unattractive.',positive_action:'advance_diligence',negative_action:'pass'};
 const base={assessment_valid:true,claims:[{...claims[0],supported:true}],investment_case:{reason:'Relevant evidence',claim_ids:['s']},questions:[q]};
 assert.equal(resolveCouncilAction(base).code,'investigate');
 for(const patch of [{positive_action:'buy'},{negative_action:'advance_diligence'},{positive_action:undefined}])assert.equal(resolveCouncilAction({...base,questions:[{...q,...patch}]}).code,'incomplete');
});
