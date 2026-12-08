// One next-action authority. Numeric score bands and user decisions deliberately
// are not inputs. Callers must validate source grounding before setting
// assessment_valid; this resolver does not claim to establish entailment.
export const ACTION_POLICY_VERSION = 2;
export const BRANCH_ACTIONS = Object.freeze(['advance_diligence', 'request_evidence', 'pass', 'defer']);
export const ACTION_LABELS = Object.freeze({
  incomplete: 'Assessment incomplete',
  pass: 'Pass',
  investigate: 'Investigate',
  review: 'Ready for investment review',
});

const text = value => typeof value === 'string' && value.trim().length > 0;

export function resolveCouncilAction(input = {}) {
  const questions = Array.isArray(input.questions) ? input.questions : [];
  const claims = new Map((input.claims || []).map(claim => [claim.id, claim]));
  const supported = basis => text(basis?.reason)
    && Array.isArray(basis.claim_ids) && basis.claim_ids.length > 0
    && basis.claim_ids.every(id => {
      const claim = claims.get(id);
      return claim?.supported === true && ['supplied', 'reported', 'verified'].includes(claim.kind)
        && Array.isArray(claim.source_refs) && claim.source_refs.length > 0;
    });
  const result = (code, reason, claimIds = []) => ({
    version: ACTION_POLICY_VERSION, code, label: ACTION_LABELS[code], reason,
    claim_ids: [...claimIds], questions: structuredClone(questions),
  });
  if (input.assessment_valid !== true) {
    return result('incomplete', 'The assessment has unresolved evidence or validation failures.');
  }
  if (input.rejection?.binding === true) {
    if (!supported(input.rejection)) {
      return result('incomplete', 'The proposed rejection lacks supported decisive evidence.');
    }
    return result('pass', input.rejection.reason, input.rejection.claim_ids);
  }
  if (!supported(input.investment_case)) {
    return result('incomplete', 'The investment case needs a supported evidence basis.');
  }
  const actionable = question => ['question', 'evidence_needed', 'if_positive', 'if_negative']
    .every(key => text(question?.[key]))
    && question.if_positive.trim().toLowerCase() !== question.if_negative.trim().toLowerCase()
    && [question.positive_action, question.negative_action].every(code => BRANCH_ACTIONS.includes(code))
    && question.positive_action !== question.negative_action;
  if (questions.length > 0) {
    if (!questions.every(actionable)) {
      return result('incomplete', 'Specify the evidence needed and how each answer changes the decision.');
    }
    return result('investigate', input.investment_case.reason, input.investment_case.claim_ids);
  }
  if (['evidence', 'terms', 'personal_context'].every(key => input.readiness?.[key] === true)) {
    return result('review', input.investment_case.reason, input.investment_case.claim_ids);
  }
  return result('incomplete', 'Investment review requires evidence, terms, and actual personal context.');
}
