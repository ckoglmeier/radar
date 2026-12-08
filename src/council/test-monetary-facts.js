import test from 'node:test';
import assert from 'node:assert/strict';
import { monetaryFact, moneyProseErrors } from './monetary-facts.js';

test('punctuation cannot become zero or consume the next USD amount', () => {
  const facts = [{ monetary: [monetaryFact('company_raise', 10000000), monetaryFact('company_financing_valuation', 50000000)] }];
  for (const text of ['USD 10M company round, USD 50M post-money cap.',
    '10 million USD company round, 50 million USD cap.', '$10,000,000 round, USD 50,000,000 cap.']) {
    assert.deepEqual(moneyProseErrors(text, facts), []);
  }
  assert.deepEqual(moneyProseErrors('USD 10M round, USD 51M cap.', facts), ['unsupported_monetary_amount']);
  assert.deepEqual(moneyProseErrors('Company cash USD 0.', facts), ['monetary_role_or_amount']);
});

test('non-dilutive grants are representable but never valuation or cash', () => {
  const facts = [{ monetary: [monetaryFact('company_grant', 3600000)] }];
  assert.deepEqual(moneyProseErrors('Non-dilutive grants $3.6M.', facts), []);
  assert.deepEqual(moneyProseErrors('Company valuation $3.6M.', facts), ['monetary_role_or_amount']);
  assert.deepEqual(moneyProseErrors('Company cash $3.6M.', facts), ['monetary_role_or_amount']);
  assert.deepEqual(moneyProseErrors('Grants $3.6M.', [{monetary:[monetaryFact('company_financing_valuation',3600000)]}]), ['monetary_role_or_amount']);
});

test('every mentioned amount still requires typed coverage', () => {
  const facts = [{monetary:[monetaryFact('company_raise',9000000),monetaryFact('company_financing_valuation',50000000)]}];
  assert.deepEqual(moneyProseErrors('$9M round at $50M cap with a $3M lead check.',facts),['unsupported_monetary_amount']);
  facts[0].monetary.push(monetaryFact('sponsor_commitment',3000000));
  assert.deepEqual(moneyProseErrors('$9M round at $50M cap with a $3M lead check.',facts),[]);
});

test('acquisition consideration is not the HoldCo financing valuation or burn', () => {
  const facts = [{ monetary: [monetaryFact('acquisition_enterprise_value', 17500000),
    monetaryFact('acquisition_cash_consideration', 14500000), monetaryFact('seller_rollover', 2000000), monetaryFact('seller_note', 1000000)] }];
  assert.deepEqual(moneyProseErrors('Acquisition EV $17.5M; cash at close $14.5M; seller rollover $2M; seller note $1M.', facts), []);
  assert.deepEqual(moneyProseErrors('Company valuation $17.5M.', facts), ['monetary_role_or_amount']);
  assert.deepEqual(moneyProseErrors('Company burn $14.5M.', facts), ['monetary_role_or_amount']);
});

test('SPV capacity never establishes an intended personal check', () => {
  const facts = [{ monetary: [monetaryFact('spv_capacity', 500000, 'USD')] }];
  assert.deepEqual(moneyProseErrors('SPV capacity $500k.', facts), []);
  assert.deepEqual(moneyProseErrors('Intended personal check $500k.', facts), ['monetary_role_or_amount']);
  assert.deepEqual(moneyProseErrors('Check minimum $500k.', facts), ['monetary_role_or_amount']);
});

test('changing capacity cannot manufacture any personal allocation', () => {
  for (const amount of [10000, 500000, 1000000]) {
    const facts = [{ monetary: [monetaryFact('spv_capacity', amount)] }];
    assert.ok(moneyProseErrors(`Personal check $${amount}.`, facts).length);
  }
});

test('money roles are distinct and unknown currency stays unknown', () => {
  assert.equal(monetaryFact('company_raise', '500000').currency, null);
  assert.throws(() => monetaryFact('personal', 1), /Invalid/);
  assert.throws(() => monetaryFact('company_raise', Infinity), /Invalid/);
  assert.throws(() => monetaryFact('company_raise', 1, '$'), /currency/);
  assert.deepEqual(moneyProseErrors('Company raise $500k; company valuation $10m.', [{ monetary: [
    monetaryFact('company_raise', 500000), monetaryFact('company_financing_valuation', 10000000),
  ] }]), []);
});

test('ordinary business dollar metrics are representable without becoming financing', () => {
  const facts = [{ monetary: [monetaryFact('company_revenue', 7000000), monetaryFact('company_order', 700000)] }];
  assert.deepEqual(moneyProseErrors('Projected revenue $7M; customer order $700k.', facts), []);
  assert.deepEqual(moneyProseErrors('Company raise $7M.', facts), ['monetary_role_or_amount']);
  assert.deepEqual(moneyProseErrors('Personal check $700k.', facts), ['monetary_role_or_amount']);
});

test('a monetary role does not leak from an earlier amount across unrelated prose', () => {
  const facts = [{ monetary: [monetaryFact('company_revenue', 7000000), monetaryFact('company_raise', 10000000)] }];
  assert.deepEqual(moneyProseErrors('Bootstrapped to ~$7M projected EO26 revenue with 47.8% gross margins before $10M seed.', facts), []);
  assert.deepEqual(moneyProseErrors('Company raise of $7M.', facts), ['monetary_role_or_amount']);
  assert.deepEqual(moneyProseErrors('Company raise is $10M.', facts), []);
  assert.deepEqual(moneyProseErrors('Personal check of $10M.', facts), ['monetary_role_or_amount']);
});
