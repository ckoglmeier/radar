// Structural grounding only. Exact citations do NOT prove semantic entailment.
// Source records must come from frozen host-owned material, never model-authored
// source text. Semantic review remains a separate acceptance gate.
export const GROUNDING_CONTRACT_VERSION = 1;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const normalized = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();

export function validateGrounding({ sources = [], claims = [], rationales = [] } = {}) {
  const errors = [];
  const sourceMap = new Map();
  for (const source of sources) {
    if (!nonempty(source.id) || !nonempty(source.text) || sourceMap.has(source.id)) {
      errors.push('Missing, empty, or duplicate source');
    } else sourceMap.set(source.id, source);
  }
  const claimMap = new Map();
  for (const claim of claims) {
    if (!nonempty(claim.id) || claimMap.has(claim.id)) {
      errors.push('Missing or duplicate claim ID');
      continue;
    }
    claimMap.set(claim.id, claim);
    if (!nonempty(claim.text) || !['supplied', 'reported', 'verified', 'assumption', 'unknown'].includes(claim.kind)) {
      errors.push(`Invalid claim: ${claim.id}`);
    }
    if (['supplied', 'reported', 'verified'].includes(claim.kind)) {
      if (!Array.isArray(claim.source_refs) || !claim.source_refs.length
        || !Array.isArray(claim.passages) || !claim.passages.length) {
        errors.push(`Claim ${claim.id} has no source passage`);
        continue;
      }
      for (const id of claim.source_refs) {
        if (!sourceMap.has(id) || !claim.passages.some(p => p.source_id === id)) {
          errors.push(`Claim ${claim.id} has an unbound source: ${id}`);
        }
      }
      for (const passage of claim.passages) {
        const source = sourceMap.get(passage.source_id);
        if (!source || !claim.source_refs.includes(passage.source_id)
          || !nonempty(passage.quote) || !source.text.includes(passage.quote)) {
          errors.push(`Claim ${claim.id} has an invalid passage`);
        }
      }
    }
  }
  const mechanisms = new Map();
  for (const rationale of rationales) {
    if (!nonempty(rationale.name) || !nonempty(rationale.mechanism)
      || !Array.isArray(rationale.claim_ids) || !rationale.claim_ids.length) {
      errors.push(`Untraceable rating rationale: ${rationale.name || 'unnamed'}`);
      continue;
    }
    for (const id of rationale.claim_ids) {
      const claim = claimMap.get(id);
      if (!claim || !['supplied', 'reported', 'verified'].includes(claim.kind)) {
        errors.push(`Rating ${rationale.name} relies on unsupported claim ${id}`);
      }
      const key = `${id}:${normalized(rationale.mechanism)}`;
      if (mechanisms.has(key) && mechanisms.get(key) !== rationale.name) {
        errors.push(`Repeated causal penalty across ${mechanisms.get(key)} and ${rationale.name}`);
      }
      mechanisms.set(key, rationale.name);
    }
  }
  return { version: GROUNDING_CONTRACT_VERSION, valid: errors.length === 0,
    errors, semantic_review_required: true };
}
