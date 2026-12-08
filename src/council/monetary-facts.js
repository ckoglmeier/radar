// Shared typed-money contract. Checks are tripwires, not semantic entailment.
export const MONEY_KINDS = ['invested_basis', 'holding_value', 'realized_proceeds', 'company_financing_valuation', 'check_minimum', 'proposed_holding_value', 'company_raise', 'sponsor_commitment', 'spv_capacity', 'intended_personal_check',
  'company_revenue', 'company_bookings', 'company_order', 'company_cash', 'company_burn', 'company_cost', 'company_profit', 'product_price', 'company_grant',
  'acquisition_enterprise_value', 'acquisition_cash_consideration', 'seller_rollover', 'seller_note'];
export function monetaryFact(kind, value, currency = null) {
  if (!MONEY_KINDS.includes(kind) || !['string', 'number'].includes(typeof value) || String(value).trim() === '' || !Number.isFinite(Number(value))) throw Error('Invalid typed monetary fact');
  if (currency != null && !/^[A-Z]{3}$/.test(currency)) throw Error('Invalid currency');
  return { kind, amount: Number(value), currency };
}

export function moneyProseErrors(prose, facts) {
  const errors = [];
  for (const clause of prose.split(/;|\n|(?<=[.!?])\s+/)) {
    let previousEnd = 0;
    // Require a digit first: a bare comma before USD is punctuation, not zero.
    // Otherwise ", USD" consumes the next prefix and hides its actual amount.
    for (const match of clause.matchAll(/(?:\$\s*|\bUSD\s+)(\d[\d,]*(?:\.\d+)?)\s*(million|thousand|[kKmM])?\b|\b(\d[\d,]*(?:\.\d+)?)\s*(million|thousand|[kKmM])?\s+USD\b/g)) {
      const scale = match[2] || match[4] || '';
      const amount = Number((match[1] || match[3]).replaceAll(',', '')) * (/^(m|million)$/i.test(scale) ? 1e6 : /^(k|thousand)$/i.test(scale) ? 1e3 : 1);
      const prefix = clause.slice(previousEnd, match.index); previousEnd = match.index + match[0].length;
      const labelMatch = [...prefix.matchAll(/acquisition (?:EV|enterprise value|cash consideration)|cash at close|seller rollover|seller note|propos(?:ed|es) (?:a )?(?:holding )?value|(?:company|financing|company financing|pre-money|post-money) valuation|check minimum|minimum check|invested basis|realized proceeds|holding value|recorded value|position value|company raise|sponsor commitment|SPV capacity|intended personal check|personal check|valuation|revenue|bookings|customer order|company cash|company burn|company cost|company profit|product price|(?:non-dilutive |company )?grants?/gi)].at(-1);
      // Only an adjacent explicit label establishes a syntactic role. Carrying
      // "revenue" across intervening prose into a later seed amount falsely
      // rejects valid evidence. Non-adjacent roles still require semantic review.
      const label = labelMatch && /^\s*(?:(?:of|is|was|at|equals)\s*)?[:=~]?\s*$/i.test(prefix.slice(labelMatch.index + labelMatch[0].length))
        ? labelMatch[0].toLowerCase() : null;
      const extended = { 'revenue': 'company_revenue', 'bookings': 'company_bookings', 'customer order': 'company_order', 'company cash': 'company_cash', 'company burn': 'company_burn', 'company cost': 'company_cost', 'company profit': 'company_profit', 'product price': 'product_price', 'company raise': 'company_raise', 'sponsor commitment': 'sponsor_commitment', 'spv capacity': 'spv_capacity', 'personal check': 'intended_personal_check', 'intended personal check': 'intended_personal_check' };
      for (const label of ['grant','grants','non-dilutive grant','non-dilutive grants','company grant','company grants']) extended[label] = 'company_grant';
      Object.assign(extended, { 'acquisition ev': 'acquisition_enterprise_value', 'acquisition enterprise value': 'acquisition_enterprise_value',
        'acquisition cash consideration': 'acquisition_cash_consideration', 'cash at close': 'acquisition_cash_consideration', 'seller rollover': 'seller_rollover', 'seller note': 'seller_note' });
      const kind = extended[label] || (!label ? null : label.startsWith('propos') ? 'proposed_holding_value' : label === 'valuation' ? 'ambiguous' : label.includes('valuation') ? 'company_financing_valuation' : label.includes('minimum') ? 'check_minimum' : label === 'invested basis' ? 'invested_basis' : label === 'realized proceeds' ? 'realized_proceeds' : 'holding_value');
      if (kind === 'ambiguous') { errors.push('ambiguous_monetary_role'); continue; }
      if (!facts.some(f => f.monetary?.some(m => m.amount === amount && (!kind || m.kind === kind)))) errors.push(kind ? 'monetary_role_or_amount' : 'unsupported_monetary_amount');
    }
  }
  return [...new Set(errors)];
}
