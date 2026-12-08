import { createHash } from 'node:crypto';

// Lossless, content-bound locators. The model selects IDs; it never supplies
// quotation text or offsets. All original characters remain in the registry.
export function sourcePassages(sources, maxCharacters = 640) {
  if (!Number.isInteger(maxCharacters) || maxCharacters < 32) throw new Error('Invalid passage size');
  const ids = new Set();
  return sources.flatMap(source => {
    if (ids.has(source.id) || typeof source.text !== 'string') throw new Error('Assessment incomplete: invalid source registry');
    ids.add(source.id);
    const digest = createHash('sha256').update(`${source.id}\0${source.text}`).digest('hex').slice(0, 16);
    const passages = [];
    let start = 0;
    while (start < source.text.length) {
      let end = Math.min(start + maxCharacters, source.text.length);
      if (end < source.text.length) {
        const newline = source.text.lastIndexOf('\n', end - 1);
        const space = source.text.lastIndexOf(' ', end - 1);
        const boundary = newline >= start + maxCharacters / 2 ? newline : space;
        if (boundary >= start + maxCharacters / 2) end = boundary + 1;
        // Do not split a UTF-16 surrogate pair.
        if (/[\uD800-\uDBFF]/.test(source.text[end - 1])) end--;
      }
      passages.push({ id: `p:${digest}:${start}-${end}`, source_id: source.id,
        start, end, quote: source.text.slice(start, end) });
      start = end;
    }
    return passages;
  });
}

export function renderSourceRegistry(sources) {
  const passages = sourcePassages(sources);
  return JSON.stringify(sources.map(({ text, ...source }) => ({ ...source,
    passages: passages.filter(p => p.source_id === source.id).map(p => ({ id: p.id, text: p.quote })) })));
}

export function bindClaimPassages(data, sources) {
  if (!data?.integrity?.claims) return data;
  const passages = new Map(sourcePassages(sources).map(p => [p.id, p]));
  const invalid = [];
  for (const claim of data.integrity.claims) {
    if (!Object.hasOwn(claim, 'passage_ids')) continue; // historical exact-quote records
    if (!Array.isArray(claim.passage_ids) || new Set(claim.passage_ids).size !== claim.passage_ids.length) {
      invalid.push(`invalid passage IDs for ${claim.id}`);
      continue;
    }
    for (const id of claim.passage_ids) if (!passages.has(id)) invalid.push(`unknown or stale passage ${id} in ${claim.id}`);
  }
  if (invalid.length) throw new Error(`Assessment incomplete: ${invalid.join('; ')}. Select exact registry IDs separately; never merge passage boundaries.`);
  const claims = data.integrity.claims.map(claim => {
    // Existing v1 records retain their original exact-quote validation. The
    // current generation schema requires passage_ids, so live output cannot
    // use this legacy path to bypass host binding.
    if (!Object.hasOwn(claim, 'passage_ids')) return claim;
    if (!Array.isArray(claim.passage_ids) || new Set(claim.passage_ids).size !== claim.passage_ids.length) {
      throw new Error(`Assessment incomplete: invalid passage IDs for ${claim.id}`);
    }
    const bound = claim.passage_ids.map(id => {
      const passage = passages.get(id);
      if (!passage) throw new Error(`Assessment incomplete: unknown or stale passage ${id}`);
      return passage;
    });
    return { ...claim, source_refs: [...new Set(bound.map(p => p.source_id))],
      passages: bound.map(p => ({ passage_id: p.id, source_id: p.source_id,
        start: p.start, end: p.end, quote: p.quote })) };
  });
  return { ...data, integrity: { ...data.integrity, claims } };
}

export function compactReviewAssessment(data) {
  const { integrity_sources, model_action_proposal, ...assessment } = data;
  if (data.transaction_assessment) {
    const { model_action_proposal, integrity_sources, integrity, ...transaction } = data.transaction_assessment;
    assessment.transaction_assessment = transaction;
  }
  if (!data.integrity) return assessment;
  return { ...assessment, integrity: { ...data.integrity,
    claims: data.integrity.claims.map(claim => {
      if (!claim.passage_ids) return claim;
      const { passages, ...boundClaim } = claim;
      return boundClaim;
    }) } };
}
