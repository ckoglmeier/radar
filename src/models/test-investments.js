#!/usr/bin/env node

// Integration tests for upsertInvestment and createValuationSnapshot.
// Always uses a migrated disposable database with its own synthetic thesis.
// Never opens the caller's DATABASE_URL or depends on legacy starter data.
//
// Run: node src/models/test-investments.js

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, withTenant, closeDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { portfolioList } from '../reports/portfolio.js';
import {
  upsertInvestment,
  createValuationSnapshot,
  addPositionManual,
  tagInvestment,
  untagInvestment,
  setConviction,
  inferAssetClass,
  assetClassReviewCandidate,
  legacyInvestmentSourceKey,
} from './investments.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.log(`  ✗ ${name}: ${e.message}`);
    failed++;
  }
}

function eq(actual, expected, msg = '') {
  if (actual !== expected) {
    throw new Error(`${msg ? msg + ': ' : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

async function expectRejects(fn, pattern) {
  let caught = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  if (!caught) throw new Error('expected function to reject');
  if (pattern && !pattern.test(caught.message)) {
    throw new Error(`expected error matching ${pattern}, got ${caught.message}`);
  }
}

// Cleanup helper — wipe rows for any company name we created.
async function cleanupCompany(company) {
  const rows = await query(`SELECT id FROM investments WHERE company_name = $1`, [company]);
  if (rows.length === 0) return;
  const ids = rows.map(r => r.id);
  // valuations is append-only — disable trigger to clean test rows.
  let triggerDisabled = false;
  try {
    await query(`ALTER TABLE valuations DISABLE TRIGGER valuations_immutable`);
    triggerDisabled = true;
    await query(`DELETE FROM valuations WHERE investment_id = ANY($1::int[])`, [ids]);
  } finally {
    if (triggerDisabled) {
      await query(`ALTER TABLE valuations ENABLE TRIGGER valuations_immutable`);
    }
  }
  await query(`DELETE FROM investment_theses WHERE investment_id = ANY($1::int[])`, [ids]);
  await query(`DELETE FROM investments WHERE id = ANY($1::int[])`, [ids]);
}

const BASE_FIELDS = {
  status: 'Closing',
  invested: 5000,
  unrealized_value: null,
  realized_value: null,
  net_value: null,
  multiple: null,
  investment_entity: null,
  lead: 'Apex Syndicate',
  investment_type: null,
  round: 'Series A+',
  stage_bucket: null,
  market: null,
  fund_name: null,
  allocation: null,
  instrument: null,
  round_size: null,
  valuation_cap_type: null,
  valuation_cap: null,
  discount: null,
  carry: null,
  share_class: null,
  source: 'angellist',
};

async function run() {
  const stamp = Date.now();

  await test('asset class inference never changes class from a company name', async () => {
    eq(inferAssetClass('EquityZen Future of Food Fund'), 'direct');
    eq(inferAssetClass('Calm Company Fund II'), 'direct');
    eq(inferAssetClass('Fundamental Labs'), 'direct');
    eq(inferAssetClass('Acme Fund', 'direct'), 'direct', 'explicit class should win');
    eq(inferAssetClass('Acme Fund', 'fund'), 'fund', 'explicit fund class should win');
  });

  await test('fund-shaped names produce review hints without mutation', async () => {
    eq(assetClassReviewCandidate('Fundamental Labs'), null);
    const candidate = assetClassReviewCandidate('EquityZen Future of Food Fund');
    eq(candidate?.suggested_asset_class, 'fund');
    eq(candidate?.reason, 'fund-name-pattern');
  });

  await test('unlabeled fund-named imports persist as direct positions pending review', async () => {
    const company = `Test Access Fund ${stamp}`;
    try {
      const { id } = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2026-01-15',
      });
      const rows = await query(`SELECT asset_class FROM investments WHERE id = $1`, [id]);
      eq(rows[0].asset_class, 'direct');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('explicit fund imports persist as fund positions', async () => {
    const company = `Test Explicit Fund ${stamp}`;
    try {
      const { id } = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2026-01-16',
        asset_class: 'fund',
      });
      const rows = await query(`SELECT asset_class FROM investments WHERE id = $1`, [id]);
      eq(rows[0].asset_class, 'fund');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('Direct import identity never reuses a same-name Fund position', async () => {
    const company = `Test Direct Import Boundary ${stamp}`;
    try {
      const [fund] = await query(`
        INSERT INTO investments
          (company_name, status, invest_date, invested, source, asset_class)
        VALUES ($1, 'Live', '2026-01-17', 999, 'fund_manual', 'fund')
        RETURNING id
      `, [company]);
      const imported = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2026-01-17',
        invested: 5_000,
      });
      if (Number(imported.id) === Number(fund.id)) {
        throw new Error('Direct importer reused the Fund position');
      }
      const fundAfter = (await query(`
        SELECT asset_class, invested FROM investments WHERE id = $1
      `, [fund.id]))[0];
      eq(fundAfter.asset_class, 'fund');
      eq(Number(fundAfter.invested), 999, 'Fund value must remain unchanged');
      eq(
        (await query(`SELECT asset_class FROM investments WHERE id = $1`, [imported.id]))[0].asset_class,
        'direct',
      );
    } finally {
      await cleanupCompany(company);
    }
  });

  // Test 1: Closing-status upsert with drifting invest_date hits the same row.
  await test('Closing rows with drifting invest_date update in place', async () => {
    const company = `Test Closing Drift ${stamp}-1`;
    try {
      const first = await upsertInvestment({
        ...BASE_FIELDS,
        company_name: company,
        invest_date: '2026-03-15',
      });
      eq(first.isNew, true, 'first insert should be new');

      const second = await upsertInvestment({
        ...BASE_FIELDS,
        company_name: company,
        invest_date: '2026-04-09',
      });
      eq(second.isNew, false, 'second insert should hit Closing match path');
      eq(second.id, first.id, 'should return same id');

      const rows = await query(`SELECT id, invest_date FROM investments WHERE company_name = $1`, [company]);
      eq(rows.length, 1, 'should be exactly one row');
      const date = rows[0].invest_date instanceof Date
        ? rows[0].invest_date.toISOString().slice(0, 10)
        : String(rows[0].invest_date).slice(0, 10);
      eq(date, '2026-04-09', 'invest_date should be updated to the latest');

      const identities = await query(`
        SELECT source_key
          FROM investment_source_identities
         WHERE investment_id = $1 AND source = 'angellist'
         ORDER BY source_key
      `, [first.id]);
      eq(identities.length, 2, 'both observed Closing dates remain stable source aliases');
      if (!identities.some(row => row.source_key === legacyInvestmentSourceKey(company, '2026-04-09'))) {
        throw new Error('latest Closing source key was not linked');
      }

      const replayOld = await upsertInvestment({
        ...BASE_FIELDS,
        company_name: company,
        invest_date: '2026-03-15',
      });
      eq(replayOld.id, first.id, 'an older export still resolves to the same position');
      const replayRow = (await query(`SELECT invest_date FROM investments WHERE id = $1`, [first.id]))[0];
      const replayDate = replayRow.invest_date instanceof Date
        ? replayRow.invest_date.toISOString().slice(0, 10)
        : String(replayRow.invest_date).slice(0, 10);
      eq(replayDate, '2026-04-09', 'an older export cannot move the Closing date backward');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('same-company same-date positions are allowed after importer cutover', async () => {
    const company = `Test Same-Day Positions ${stamp}-8`;
    try {
      await query(`
        INSERT INTO investments
          (company_name, invest_date, source, asset_class, investment_entity)
        VALUES
          ($1, '2026-02-10', 'employment_manual', 'direct', 'Personal'),
          ($1, '2026-02-10', 'employment_manual', 'direct', 'Trust')
      `, [company]);
      const rows = await query(`SELECT id FROM investments WHERE company_name = $1`, [company]);
      eq(rows.length, 2, 'same-day positions remain distinct');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('legacy fallback fails closed when same-day identity is ambiguous', async () => {
    const company = `Test Ambiguous Legacy ${stamp}-9`;
    try {
      await query(`
        INSERT INTO investments
          (company_name, status, invest_date, invested, source, asset_class)
        VALUES
          ($1, 'Live', '2026-02-11', 100, 'legacy-fixture', 'direct'),
          ($1, 'Live', '2026-02-11', 200, 'legacy-fixture', 'direct')
      `, [company]);
      await expectRejects(
        () => upsertInvestment({
          ...BASE_FIELDS,
          status: 'Live',
          company_name: company,
          invest_date: '2026-02-11',
          source: 'legacy-fixture',
        }),
        /ambiguous legacy investment identity/
      );
      const rows = await query(`SELECT id FROM investments WHERE company_name = $1`, [company]);
      eq(rows.length, 2, 'ambiguous fallback makes no writes');
    } finally {
      await cleanupCompany(company);
    }
  });

  // Test 2: Non-Closing rows with different dates produce two rows.
  await test('Non-Closing rows with different invest_dates do not collide', async () => {
    const company = `Test Live Two-Lot ${stamp}-2`;
    try {
      const first = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2025-01-10',
      });
      const second = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2025-08-20',
      });
      eq(first.isNew, true);
      eq(second.isNew, true);
      const rows = await query(`SELECT id FROM investments WHERE company_name = $1`, [company]);
      eq(rows.length, 2, 'should be two distinct rows');
    } finally {
      await cleanupCompany(company);
    }
  });

  // Test 3: Closing rows with different invested amounts do NOT collide.
  // Protects the follow-on SPV case (same company, same lead, different SPV size).
  await test('Closing rows with different invested amounts do not collide', async () => {
    const company = `Test Closing Multi-SPV ${stamp}-3`;
    try {
      const first = await upsertInvestment({
        ...BASE_FIELDS,
        company_name: company,
        invested: 4954,
        invest_date: '2025-03-27',
      });
      const second = await upsertInvestment({
        ...BASE_FIELDS,
        company_name: company,
        invested: 2303,
        invest_date: '2025-12-17',
      });
      eq(first.isNew, true);
      eq(second.isNew, true, 'different invested amount should not match');
      const rows = await query(`SELECT id, invested FROM investments WHERE company_name = $1 ORDER BY invest_date`, [company]);
      eq(rows.length, 2, 'should be two distinct rows');
    } finally {
      await cleanupCompany(company);
    }
  });

  // Test 4: createValuationSnapshot dedups on (investment_id, snapshot_date).
  await test('createValuationSnapshot is idempotent for same day', async () => {
    const company = `Test Snapshot Dedup ${stamp}-4`;
    try {
      const { id } = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2025-01-10',
      });
      await createValuationSnapshot(id, {
        unrealized_value: 1000, realized_value: null, net_value: 1000, multiple: 1.0,
      });
      await createValuationSnapshot(id, {
        unrealized_value: 1500, realized_value: null, net_value: 1500, multiple: 1.5,
      });
      const rows = await query(
        `SELECT COUNT(*)::int AS n FROM valuations WHERE investment_id = $1 AND snapshot_date = CURRENT_DATE`,
        [id]
      );
      eq(rows[0].n, 1, 'second insert should be a no-op due to unique constraint');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('addPositionManual creates an investment row, manual snapshot, and list entry', async () => {
    const company = `Test Manual Position ${stamp}-5`;
    try {
      const added = await addPositionManual({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2026-02-03',
        invested: 12000,
        unrealized_value: 15000,
        realized_value: 1000,
        net_value: 16000,
        multiple: 1.333333,
      });

      const rows = await query(
        `SELECT source, invested, net_value FROM investments WHERE id = $1`,
        [added.id]
      );
      eq(rows.length, 1, 'manual add should create one investment row');
      eq(rows[0].source, 'manual', 'manual add should stamp investment source');
      eq(Number(rows[0].invested), 12000, 'invested should round-trip');
      eq(Number(rows[0].net_value), 16000, 'net value should round-trip');

      const snapshots = await query(
        `SELECT source, net_value FROM valuations WHERE investment_id = $1 AND snapshot_date = CURRENT_DATE`,
        [added.id]
      );
      eq(snapshots.length, 1, 'manual add should create one valuation snapshot');
      eq(snapshots[0].source, 'manual_position', 'manual snapshot should use manual source');
      eq(Number(snapshots[0].net_value), 16000, 'snapshot net value should round-trip');

      const listed = await portfolioList('company_name', {
        since: '2026-02-03',
        until: '2026-02-03',
      });
      const row = listed.find(r => r.id === added.id);
      if (!row) throw new Error('manual add should appear in portfolioList');
      eq(row.company_name, company, 'portfolio list company');
      eq(Number(row.net_value), 16000, 'portfolio list net value');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('tagInvestment and untagInvestment round-trip thesis links', async () => {
    const company = `Test Thesis Tag ${stamp}-6`;
    try {
      const { id } = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2026-02-04',
      });
      const theses = await query(`SELECT id FROM theses ORDER BY id LIMIT 1`);
      if (theses.length === 0) throw new Error('expected at least one thesis');

      const tagged = await tagInvestment(id, theses[0].id, {
        isPrimary: true,
        confidence: 'manual',
        taggedBy: 'test',
        weight: 75,
      });
      if (!tagged) throw new Error('tagInvestment should insert a row');

      const links = await query(
        `SELECT is_primary, confidence, tagged_by, weight
         FROM investment_theses
         WHERE investment_id = $1 AND thesis_id = $2`,
        [id, theses[0].id]
      );
      eq(links.length, 1, 'expected thesis link to exist');
      eq(links[0].is_primary, true, 'is_primary should round-trip');
      eq(links[0].confidence, 'manual', 'confidence should round-trip');
      eq(links[0].tagged_by, 'test', 'tagged_by should round-trip');
      eq(Number(links[0].weight), 75, 'weight should round-trip');

      const removed = await untagInvestment(id, theses[0].id);
      if (!removed) throw new Error('untagInvestment should delete the row');

      const after = await query(
        `SELECT COUNT(*)::int AS n FROM investment_theses WHERE investment_id = $1 AND thesis_id = $2`,
        [id, theses[0].id]
      );
      eq(after[0].n, 0, 'thesis link should be removed');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('setConviction updates conviction_now and conviction_entry', async () => {
    const company = `Test Conviction ${stamp}-7`;
    try {
      const { id } = await upsertInvestment({
        ...BASE_FIELDS,
        status: 'Live',
        company_name: company,
        invest_date: '2026-02-05',
      });

      const updated = await setConviction(id, { now: 4.5, entry: 3.5 });
      if (!updated) throw new Error('setConviction should update the investment');
      eq(Number(updated.conviction_now), 4.5, 'conviction_now should round-trip');
      eq(Number(updated.conviction_entry), 3.5, 'conviction_entry should round-trip');

      const rows = await query(
        `SELECT conviction_now, conviction_entry FROM investments WHERE id = $1`,
        [id]
      );
      eq(Number(rows[0].conviction_now), 4.5, 'stored conviction_now');
      eq(Number(rows[0].conviction_entry), 3.5, 'stored conviction_entry');
    } finally {
      await cleanupCompany(company);
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const scratch = mkdtempSync(join(tmpdir(), 'radar-investment-model-test-'));
try {
  await withTenant(`file:${join(scratch, 'db')}`, async () => {
    await runMigrations({ seedLegacyTheses: false });
    await query("INSERT INTO theses(name, description) VALUES ('Synthetic tagging thesis', 'Fictional test preference')");
    await run();
  });
} catch (err) {
  console.error('FATAL:', err);
  process.exitCode = 1;
} finally { await closeDb(); rmSync(scratch, { recursive: true, force: true }); }
