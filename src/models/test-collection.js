#!/usr/bin/env node
// Art & collectibles storage/lifecycle tests. Self-contained: builds a scratch
// PGlite workspace, so it never touches a real database.
// Run: node src/models/test-collection.js

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, query, withTenant } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { createDatabaseBackupPayload, restoreDatabase } from '../db/backup.js';
import { createRoom, addHolding } from './rooms.js';
import { accessDocumentBytes, createDocument } from './documents.js';
import { buildEmploymentEquityAudit } from './employment-equity-audit.js';
import * as C from './collection.js';

const scratch = mkdtempSync(join(tmpdir(), 'radar-collection-'));
const url = `file:${join(scratch, 'db')}`;
let passed = 0;
let failed = 0;

async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.log(`  ✗ ${name}: ${e.stack || e.message}`); failed++; }
}
const rejects = (fn, code) => assert.rejects(fn, e => e.code === code || (console.log('got', e.code, e.message), false));
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

async function run() {
  await runMigrations();

  const owned = async (name = 'Blue Vessel', extra = {}) => C.createCollectionItem({ stage: 'owned', fields: { name, ...extra } });
  const considering = async (name = 'Tide Study No. 3', extra = {}) => C.createCollectionItem({ stage: 'considering', fields: { name, ...extra } });

  await test('getCollectionRoom never creates; ensure creates one object-shaped room', async () => {
    assert.equal(await C.getCollectionRoom(), null);
    assert.deepEqual(await C.listCollectionItems({}), []);
    assert.equal((await query(`SELECT count(*)::int n FROM rooms`))[0].n, 0);
    const room = await C.ensureCollectionRoom();
    assert.equal(room.cols.kind, 'art_collectibles_library');
    assert.equal(room.cols.revision, 1);
    assert.ok(!/fund/i.test(room.name));
  });

  await test('concurrent ensureCollectionRoom produces one room', async () => {
    await query(`DELETE FROM rooms`);
    const rooms = await Promise.all(Array.from({ length: 8 }, () => C.ensureCollectionRoom()));
    assert.equal(new Set(rooms.map(r => r.id)).size, 1);
    assert.equal((await query(`SELECT count(*)::int n FROM rooms`))[0].n, 1);
  });

  await test('unique index rejects a second collection room', async () => {
    await assert.rejects(() => createRoom({ name: 'Dup', cols: { kind: 'art_collectibles_library' } }));
  });

  await test('sparse name-only create for owned and considering', async () => {
    const a = await owned();
    const b = await considering();
    assert.equal(a.stage, 'owned');
    assert.equal(b.stage, 'considering');
    assert.equal(a.revision, 1);
    assert.equal(a.purchase.totalPaidCents, null);
    assert.equal((await query(`SELECT investment_id FROM room_holdings WHERE id=$1`, [a.id]))[0].investment_id, null);
    assert.equal((await query(`SELECT count(*)::int n FROM investments`))[0].n, 0);
  });

  await test('validation rejections', async () => {
    const bads = [
      [{ name: '' }, 'required'],
      [{ name: 'x'.repeat(201) }, 'too_long'],
      [{ name: 'A', askingPriceCents: 12.5 }, 'invalid_cents'],
      [{ name: 'A', askingPriceCents: -1 }, 'invalid_cents'],
      [{ name: 'A', askingPriceCents: Number.MAX_SAFE_INTEGER + 2 }, 'invalid_cents'],
      [{ name: 'A', askingPriceCents: '100' }, 'invalid_cents'],
      [{ name: 'A', currency: 'EUR' }, 'unsupported_currency'],
      [{ name: 'A', sourceUrl: 'javascript:alert(1)' }, 'invalid_url'],
      [{ name: 'A', sourceUrl: 'ftp://example.com/x' }, 'invalid_url'],
      [{ name: 'A', notes: 'n'.repeat(4001) }, 'too_long'],
      [{ name: 'A', maker: 'm'.repeat(301) }, 'too_long'],
      [{ name: 'A', purchase: { purchaseDate: '2026-02-30' } }, 'invalid_date'],
      [{ name: 'A', purchase: { purchaseDate: '2026-2-3' } }, 'invalid_date'],
      [{ name: 'A', purchase: { totalPaidCents: 1.5 } }, 'invalid_cents'],
      [{ name: 'A', bogus: 1 }, 'unknown_field'],
      [{ name: 'A', stage: 'sold' }, 'forbidden_field'],
    ];
    for (const [fields, code] of bads) await rejects(() => C.createCollectionItem({ stage: 'owned', fields }), code);
    await rejects(() => C.createCollectionItem({ stage: 'sold', fields: { name: 'A' } }), 'invalid_stage');
    const ok = await owned('Dated Piece', { sourceUrl: 'https://example.com/a', purchase: { purchaseDate: '2024-02-29', totalPaidCents: 0 } });
    assert.equal(ok.purchase.purchaseDate, '2024-02-29');
    assert.equal(C.normalizeCents(0, 'x'), 0);
  });

  await test('create is idempotent on opId', async () => {
    const a = await C.createCollectionItem({ stage: 'owned', fields: { name: 'Once' }, opId: 'create-1' });
    const b = await C.createCollectionItem({ stage: 'owned', fields: { name: 'Once' }, opId: 'create-1' });
    assert.equal(a.id, b.id);
  });

  await test('edit with stale revision conflicts and returns current; patch restrictions', async () => {
    const item = await owned('Edit Me');
    const v2 = await C.updateCollectionItem(item.id, { expectedRevision: 1, patch: { maker: 'Example Maker', notes: 'n' } });
    assert.equal(v2.revision, 2);
    assert.equal(v2.maker, 'Example Maker');
    await assert.rejects(() => C.updateCollectionItem(item.id, { expectedRevision: 1, patch: { maker: 'Other' } }), e => {
      assert.ok(e instanceof C.CollectionConflictError);
      assert.equal(e.code, 'revision_conflict');
      assert.equal(e.current.revision, 2);
      assert.equal(e.current.maker, 'Example Maker');
      return true;
    });
    for (const k of ['stage', 'sale', 'loan', 'decisions', 'history', 'valuations', 'analysis']) {
      await rejects(() => C.updateCollectionItem(item.id, { expectedRevision: 2, patch: { [k]: [] } }), 'forbidden_field');
    }
    await rejects(() => C.updateCollectionItem(item.id, { expectedRevision: 2, patch: {} }), 'empty_patch');
    await assert.rejects(() => C.updateCollectionItem(999999, { expectedRevision: 1, patch: { name: 'x' } }), C.CollectionNotFoundError);
  });

  await test('concurrent writes at one revision: exactly one wins', async () => {
    const item = await owned('Race');
    const results = await Promise.allSettled([1, 2, 3].map(n => C.updateCollectionItem(item.id, { expectedRevision: 1, patch: { notes: `n${n}` } })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal((await C.getCollectionItem(item.id)).revision, 2);
  });

  await test('duplicate buy with same opId yields a single decision', async () => {
    const item = await considering('Buy Twice');
    const bought = await C.buyCollectionItem(item.id, { expectedRevision: 1, opId: 'buy-1', purchase: { totalPaidCents: 120000, purchaseDate: '2026-03-01', seller: 'Example Gallery' }, reason: 'fits' });
    const again = await C.buyCollectionItem(item.id, { expectedRevision: 1, opId: 'buy-1', purchase: { totalPaidCents: 120000, purchaseDate: '2026-03-01' } });
    assert.equal(again.revision, bought.revision);
    assert.equal(again.decisions.filter(d => d.type === 'bought').length, 1);
    await rejects(() => C.buyCollectionItem(item.id, { expectedRevision: bought.revision, opId: 'buy-2' }), 'invalid_transition');
  });

  await test('full lifecycle: considering -> owned -> loaned(edit) -> owned -> sold -> correct', async () => {
    const item = await considering('Lifecycle', { location: 'Studio' });
    let it = await C.buyCollectionItem(item.id, { expectedRevision: 1, opId: 'l-buy', purchase: { totalPaidCents: 50000, purchaseDate: '2026-01-10' } });
    assert.equal(it.stage, 'owned');
    it = await C.updateCollectionItem(it.id, { expectedRevision: it.revision, patch: { location: 'Hall' } });
    it = await C.startCollectionLoan(it.id, { expectedRevision: it.revision, opId: 'l-loan', borrower: 'Example Museum', location: 'Museum East', dueBack: '2026-06-01' });
    assert.equal(it.stage, 'loaned');
    assert.equal(it.location, 'Museum East');
    assert.equal(it.loan.previousLocation, 'Hall');
    await rejects(() => C.updateCollectionItem(it.id, { expectedRevision: it.revision, patch: { location: 'Nope' } }), 'loaned_location');
    await rejects(() => C.startCollectionLoan(it.id, { expectedRevision: it.revision, opId: 'x', borrower: 'B', location: 'L', dueBack: '2026-06-01' }), 'invalid_transition');
    it = await C.editCollectionLoan(it.id, { expectedRevision: it.revision, borrower: 'Example Museum', location: 'Museum West', dueBack: '2026-07-01' });
    assert.equal(it.loan.edits.length, 1);
    assert.equal(it.loan.edits[0].previous.dueBack, '2026-06-01');
    assert.equal(it.location, 'Museum West');
    it = await C.returnCollectionLoan(it.id, { expectedRevision: it.revision, opId: 'l-ret' });
    assert.equal(it.stage, 'owned');
    assert.equal(it.location, 'Hall');
    assert.equal(it.loan, null);
    assert.equal(it.loanHistory.length, 1);
    assert.equal(it.loanHistory[0].endReason, 'returned');
    it = await C.sellCollectionItem(it.id, { expectedRevision: it.revision, opId: 'l-sell', salePriceCents: 90000, saleDate: '2026-08-01', reason: 'upgrade' });
    assert.equal(it.stage, 'sold');
    const soldDecision = it.decisions.find(d => d.type === 'sold');
    assert.ok(soldDecision);
    await rejects(() => C.sellCollectionItem(it.id, { expectedRevision: it.revision, opId: 'l-sell2', salePriceCents: 1, saleDate: '2026-08-02' }), 'invalid_transition');
    await rejects(() => C.correctCollectionSale(it.id, { expectedRevision: it.revision, salePriceCents: 1, saleDate: '2026-02-30' }), 'invalid_date');
    it = await C.correctCollectionSale(it.id, { expectedRevision: it.revision, salePriceCents: 95000, saleDate: '2026-08-03', note: 'fees' });
    assert.equal(it.sale.salePriceCents, 95000);
    assert.deepEqual(it.sale.corrections[0].previous, { salePriceCents: 90000, saleDate: '2026-08-01' });
    assert.equal(it.decisions.find(d => d.type === 'correction').refersTo, soldDecision.id);
    assert.ok(it.history.length >= 6);
  });

  await test('sale during loan ends loan preserving it in loanHistory', async () => {
    let it = await owned('Loaned Then Sold', { location: 'Vault' });
    it = await C.startCollectionLoan(it.id, { expectedRevision: 1, opId: 'ls-loan', borrower: 'Example Museum', location: 'Gallery 2', dueBack: '2026-09-01' });
    it = await C.sellCollectionItem(it.id, { expectedRevision: it.revision, opId: 'ls-sell', salePriceCents: 1000, saleDate: '2026-04-01' });
    assert.equal(it.loan, null);
    assert.equal(it.loanHistory.length, 1);
    assert.equal(it.loanHistory[0].endReason, 'sold');
    assert.equal(it.loanHistory[0].borrower, 'Example Museum');
  });

  await test('pass archives; restore keeps considering; archive is visibility only', async () => {
    let it = await considering('Pass Me');
    it = await C.passCollectionItem(it.id, { expectedRevision: 1, opId: 'p1', reason: 'too dark' });
    assert.equal(it.stage, 'considering');
    assert.ok(it.archivedAt);
    assert.equal(it.decisions[0].type, 'passed');
    assert.equal((await C.listCollectionItems({ view: 'opportunities' })).some(i => i.id === it.id), false);
    assert.equal((await C.listCollectionItems({ view: 'opportunities', archived: true })).some(i => i.id === it.id), true);
    assert.equal((await C.listCollectionItems({ view: 'opportunities', archived: 'any' })).some(i => i.id === it.id), true);
    await rejects(() => C.buyCollectionItem(it.id, { expectedRevision: it.revision, opId: 'p-buy' }), 'invalid_transition');
    it = await C.restoreCollectionItem(it.id, { expectedRevision: it.revision, opId: 'p-r' });
    assert.equal(it.stage, 'considering');
    assert.equal(it.archivedAt, null);
    assert.deepEqual(it.decisions.map(d => d.type), ['passed', 'restored']);
    // archive an owned item: stage and facts untouched
    let o = await owned('Archive Me', { purchase: { totalPaidCents: 100, purchaseDate: '2026-01-02' } });
    o = await C.archiveCollectionItem(o.id, { expectedRevision: 1 });
    assert.equal(o.stage, 'owned');
    assert.ok(o.archivedAt);
    assert.equal(o.decisions.length, 0);
    await rejects(() => C.archiveCollectionItem(o.id, { expectedRevision: o.revision }), 'invalid_transition');
    o = await C.restoreCollectionItem(o.id, { expectedRevision: o.revision, opId: 'a-r' });
    assert.equal(o.archivedAt, null);
    assert.equal(o.decisions.length, 0);
  });

  await test('search q matches name, maker, location, gallery, notes', async () => {
    await owned('Searchable', { maker: 'Zed Maker', gallery: 'Quay Gallery', location: 'Attic', notes: 'oxidized' });
    for (const q of ['searchable', 'ZED', 'quay', 'attic', 'OXIDIZ']) assert.ok((await C.listCollectionItems({ q })).length >= 1, q);
    assert.equal((await C.listCollectionItems({ q: 'no-such-thing' })).length, 0);
  });

  await test('reflection and valuation validation and supersession', async () => {
    let it = await owned('Valued');
    await rejects(() => C.addCollectionReflection(it.id, { expectedRevision: 1, decisionId: 'nope', text: 'x' }), 'unknown_decision');
    const v = (x) => ({ basis: 'market', asOf: '2026-01-01', provenance: 'owner_estimate', ...x });
    await rejects(() => C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({}) }), 'point_xor_range');
    await rejects(() => C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({ amountCents: 5, lowCents: 1, highCents: 2 }) }), 'point_xor_range');
    await rejects(() => C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({ lowCents: 9, highCents: 2 }) }), 'invalid_range');
    await rejects(() => C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({ amountCents: 5, asOf: '2026-13-01' }) }), 'invalid_date');
    await rejects(() => C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({ amountCents: 5, supersedes: 'missing' }) }), 'unknown_supersedes');
    await rejects(() => C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({ amountCents: 5, currency: 'EUR' }) }), 'unsupported_currency');
    it = await C.addCollectionValuation(it.id, { expectedRevision: 1, valuation: v({ amountCents: 5 }) });
    it = await C.addCollectionValuation(it.id, { expectedRevision: it.revision, valuation: v({ amountCents: 7, supersedes: it.valuations[0].id }) });
    assert.equal(it.valuations.length, 2);
  });

  await test('reflection refers to a real decision', async () => {
    let it = await considering('Reflect');
    it = await C.passCollectionItem(it.id, { expectedRevision: 1, opId: 'rf', reason: 'r' });
    it = await C.addCollectionReflection(it.id, { expectedRevision: it.revision, decisionId: it.decisions[0].id, text: 'Still agree' });
    assert.equal(it.decisions.at(-1).type, 'reflection');
    assert.equal(it.decisions.at(-1).refersTo, it.decisions[0].id);
    assert.equal(it.decisions.length, 2);
  });

  await test('reflection on a piece added as owned stands alone', async () => {
    let it = await owned('Direct add');
    it = await C.addCollectionReflection(it.id, { expectedRevision: 1, text: 'Still glad' });
    assert.equal(it.decisions.at(-1).type, 'reflection');
    assert.equal(it.decisions.at(-1).refersTo, null);
    const c = await considering('Not yet');
    await rejects(() => C.addCollectionReflection(c.id, { expectedRevision: 1, text: 'x' }), 'invalid_transition');
  });

  await test('primary photo: rejects wrong-holding doc, svg, other entities; accepts jpeg/png/webp', async () => {
    const a = await owned('Photo A');
    const b = await owned('Photo B');
    const png = await C.attachCollectionDocument(a.id, { filename: 'a.png', mime: 'image/png', content: PNG });
    assert.equal(png.processing_policy, 'local_only');
    assert.equal(png.sync_policy, 'encrypted_backup_allowed');
    assert.equal(png.entity_type, 'room_holding');
    const svg = await C.attachCollectionDocument(a.id, { filename: 'a.svg', mime: 'image/svg+xml', content: '<svg/>' });
    const pdf = await C.attachCollectionDocument(a.id, { filename: 'a.pdf', mime: 'application/pdf', content: '%PDF' });
    await rejects(() => C.setCollectionPrimaryPhoto(b.id, { expectedRevision: 1, documentId: png.id }), 'invalid_document');
    await rejects(() => C.setCollectionPrimaryPhoto(a.id, { expectedRevision: 1, documentId: svg.id }), 'invalid_photo_type');
    await rejects(() => C.setCollectionPrimaryPhoto(a.id, { expectedRevision: 1, documentId: pdf.id }), 'invalid_photo_type');
    await rejects(() => C.setCollectionPrimaryPhoto(a.id, { expectedRevision: 1, documentId: 987654 }), 'invalid_document');
    let it = await C.setCollectionPrimaryPhoto(a.id, { expectedRevision: 1, documentId: png.id });
    assert.equal(it.primaryPhotoDocumentId, png.id);
    assert.equal(it.documents.length, 3);
    it = await C.setCollectionPrimaryPhoto(a.id, { expectedRevision: it.revision, documentId: null });
    assert.equal(it.primaryPhotoDocumentId, null);
    await assert.rejects(() => C.attachCollectionDocument(999999, { filename: 'x.png', mime: 'image/png', content: PNG }), C.CollectionNotFoundError);
  });

  await test('document processing policy: scoped, audited, enforced by accessDocumentBytes', async () => {
    const a = await owned('Policy A');
    const b = await owned('Policy B');
    const doc = await C.attachCollectionDocument(a.id, { filename: 'p.png', mime: 'image/png', content: PNG });
    const other = await C.attachCollectionDocument(b.id, { filename: 'q.png', mime: 'image/png', content: PNG });
    const [inv] = await query(`INSERT INTO investments (company_name, invest_date, status, source) VALUES ('Example Co', '2026-01-01', 'Live', 'test') RETURNING id`);
    const foreign = await createDocument({ entity_type: 'investment', entity_id: String(inv.id), filename: 'f.txt', mime: 'text/plain', content: 'x' });
    await rejects(() => C.setCollectionDocumentProcessingPolicy(a.id, { documentId: other.id, processingPolicy: 'model_allowed' }), 'invalid_document');
    await rejects(() => C.setCollectionDocumentProcessingPolicy(a.id, { documentId: foreign.id, processingPolicy: 'model_allowed' }), 'invalid_document');
    await rejects(() => C.setCollectionDocumentProcessingPolicy(a.id, { documentId: doc.id, processingPolicy: 'public' }), 'invalid_policy');
    await assert.rejects(() => accessDocumentBytes({ documentId: doc.id, purpose: 'model', executionMode: 'desktop' }), e => e.code === 'DOCUMENT_POLICY_DENIED');
    const before = (await C.getCollectionItem(a.id)).revision;
    const meta = await C.setCollectionDocumentProcessingPolicy(a.id, { documentId: doc.id, processingPolicy: 'model_allowed' });
    assert.equal(meta.processing_policy, 'model_allowed');
    assert.ok((await accessDocumentBytes({ documentId: doc.id, purpose: 'model', executionMode: 'desktop' })));
    const after = await C.getCollectionItem(a.id);
    assert.equal(after.revision, before + 1);
    const ev = after.history.at(-1);
    assert.equal(ev.type, 'document_policy');
    assert.deepEqual(ev.detail, { documentId: doc.id, from: 'local_only', to: 'model_allowed' });
    await C.setCollectionDocumentProcessingPolicy(a.id, { documentId: doc.id, processingPolicy: 'local_only' });
    await assert.rejects(() => accessDocumentBytes({ documentId: doc.id, purpose: 'model', executionMode: 'desktop' }), e => e.code === 'DOCUMENT_POLICY_DENIED');
    const noop = await C.getCollectionItem(a.id);
    await C.setCollectionDocumentProcessingPolicy(a.id, { documentId: doc.id, processingPolicy: 'local_only' });
    assert.equal((await C.getCollectionItem(a.id)).revision, noop.revision);
  });

  await test('recordCollectionAnalysis updates only analysis, no revision bump; failed keeps last success', async () => {
    const it = await owned('Analyzed');
    const packet = await C.attachCollectionDocument(it.id, { filename: 'radar-analysis-a1.json', mime: 'application/json', content: '{}' });
    const ref = (n, status = 'ok') => ({ analysisId: `a${n}`, documentId: packet.id, createdAt: '2026-05-01T00:00:00.000Z', status, inputFingerprint: `fp${n}` });
    await C.recordCollectionAnalysis(it.id, ref(1));
    let cur = await C.recordCollectionAnalysis(it.id, ref(2));
    assert.equal(cur.revision, 1);
    assert.equal(cur.analysis.latest.analysisId, 'a2');
    assert.equal(cur.analysis.runs.length, 2);
    cur = await C.recordCollectionAnalysis(it.id, ref(3, 'failed'));
    assert.equal(cur.analysis.latest.analysisId, 'a2');
    assert.equal(cur.analysis.runs.length, 3);
    await rejects(() => C.recordCollectionAnalysis(it.id, { ...ref(4), documentId: 424242 }), 'invalid_document');
    // concurrent pointer writes all land
    await Promise.all([5, 6, 7, 8].map(n => C.recordCollectionAnalysis(it.id, ref(n))));
    assert.equal((await C.getCollectionItem(it.id)).analysis.runs.length, 7);
    assert.equal((await C.getCollectionItem(it.id)).revision, 1);
  });

  await test('unknown legacy keys are preserved through writes', async () => {
    const it = await owned('Legacy Keys');
    await query(`UPDATE room_holdings SET cells = jsonb_set(cells, '{futureKey}', '"keep"') WHERE id = $1`, [it.id]);
    const out = await C.updateCollectionItem(it.id, { expectedRevision: 1, patch: { notes: 'z' } });
    assert.equal(out.futureKey, 'keep');
  });

  // --- budget -----------------------------------------------------------
  await test('budget: year boundary, archived counted, considering excluded, missing reported, unset => null, overspend', async () => {
    await query(`DELETE FROM room_holdings`);
    const mk = (name, stage, purchase) => C.createCollectionItem({ stage, fields: { name, purchase } });
    const a = await mk('Dec31', 'owned', { totalPaidCents: 100, purchaseDate: '2025-12-31' });
    const b = await mk('Jan01', 'owned', { totalPaidCents: 200, purchaseDate: '2026-01-01' });
    const c = await mk('Arch', 'owned', { totalPaidCents: 300, purchaseDate: '2026-06-01' });
    await C.archiveCollectionItem(c.id, { expectedRevision: 1 });
    await mk('Cons', 'considering', { totalPaidCents: 9999, purchaseDate: '2026-06-01' });
    const d = await mk('NoCost', 'owned', { purchaseDate: '2026-02-02' });
    const e = await mk('NoDate', 'owned', { totalPaidCents: 50 });
    let sold = await mk('SoldOne', 'owned', { totalPaidCents: 400, purchaseDate: '2026-03-03' });
    sold = await C.sellCollectionItem(sold.id, { expectedRevision: 1, opId: 'b-sell', salePriceCents: 100000, saleDate: '2026-04-04' });
    let r = await C.getCollectionBudget(2026);
    assert.equal(r.spentCents, 200 + 300 + 400);
    assert.equal(r.budgetCents, null);
    assert.equal(r.remainingCents, null);
    assert.equal(r.overBy, null);
    assert.deepEqual(r.missing.noCost, [d.id]);
    assert.deepEqual(r.missing.noDate, [e.id]);
    assert.equal(r.purchases.length, 4);
    assert.ok(r.purchases.find(p => p.id === c.id).archived);
    assert.equal((await C.getCollectionBudget('2025')).spentCents, 100);
    let room = await C.ensureCollectionRoom();
    room = await C.setCollectionBudget(2026, { expectedRoomRevision: room.cols.revision, amountCents: 1000 });
    r = await C.getCollectionBudget(2026);
    assert.equal(r.remainingCents, 100);
    assert.equal(r.overBy, null);
    room = await C.setCollectionBudget(2026, { expectedRoomRevision: room.cols.revision, amountCents: 800 });
    r = await C.getCollectionBudget(2026);
    assert.equal(r.overBy, 100);
    assert.equal(r.remainingCents, 0);
    await assert.rejects(() => C.setCollectionBudget(2026, { expectedRoomRevision: 1, amountCents: 5 }), C.CollectionConflictError);
    await rejects(() => C.setCollectionBudget(2026, { expectedRoomRevision: room.cols.revision, amountCents: 1.5 }), 'invalid_cents');
    await rejects(() => C.setCollectionBudget('26', { expectedRoomRevision: room.cols.revision, amountCents: 5 }), 'invalid_year');
    room = await C.setCollectionBudget(2026, { expectedRoomRevision: room.cols.revision, amountCents: null });
    assert.equal((await C.getCollectionBudget(2026)).budgetCents, null);
    void a; void b;
  });

  // --- value ------------------------------------------------------------
  await test('value summary: points, ranges without midpoint, sold excluded, loaned included, insurance separate, missing not zero', async () => {
    await query(`DELETE FROM room_holdings`);
    const val = (x) => ({ basis: 'market', asOf: '2026-02-01', provenance: 'owner_estimate', ...x });
    const mk = async (name, vals, stage = 'owned') => {
      let it = await C.createCollectionItem({ stage: 'owned', fields: { name } });
      for (const v of vals) it = await C.addCollectionValuation(it.id, { expectedRevision: it.revision, valuation: v });
      if (stage === 'loaned') it = await C.startCollectionLoan(it.id, { expectedRevision: it.revision, opId: `v-${name}`, borrower: 'Example Museum', location: 'L', dueBack: '2027-01-01' });
      if (stage === 'sold') it = await C.sellCollectionItem(it.id, { expectedRevision: it.revision, opId: `v-${name}`, salePriceCents: 1, saleDate: '2026-03-01' });
      return it;
    };
    await mk('Point', [val({ amountCents: 1000 })]);
    await mk('Range', [val({ lowCents: 2000, highCents: 3000, asOf: '2025-06-01' })]);
    await mk('Loaned', [val({ amountCents: 500 }), val({ basis: 'insurance_replacement', amountCents: 9000 })], 'loaned');
    await mk('Sold', [val({ amountCents: 777777 })], 'sold');
    await mk('Missing', []);
    const superseded = await mk('Superseded', [val({ amountCents: 100 })]);
    await C.addCollectionValuation(superseded.id, { expectedRevision: superseded.revision, valuation: val({ amountCents: 150, supersedes: superseded.valuations[0].id }) });
    const s = await C.collectionValueSummary();
    assert.equal(s.pointCents, 1000 + 500 + 150);
    assert.equal(s.lowCents, 2000);
    assert.equal(s.highCents, 3000);
    assert.equal(s.itemsWithValue, 4);
    assert.equal(s.itemsWithoutValue, 1);
    assert.equal(s.oldestAsOf, '2025-06-01');
    assert.equal(s.insurance.pointCents, 9000);
    assert.equal(s.insurance.itemsWithValue, 1);
    assert.equal(s.insurance.itemsWithoutValue, 4);
  });

  // --- lens -------------------------------------------------------------
  await test('lens save: exact wording/order, empty list, >6 rejected, versions append, stale conflict', async () => {
    let room = await C.ensureCollectionRoom();
    const pri = ['Quiet  color ', 'Local artists', 'Works on paper'].map((text, i) => ({ text, note: i ? '' : 'n', mustHave: i === 0 }));
    room = await C.saveCollectionLens({ expectedRoomRevision: room.cols.revision, label: 'Household', priorities: pri });
    const lens = room.cols.lenses[0];
    assert.deepEqual(lens.versions[0].priorities.map(p => p.text), ['Quiet  color ', 'Local artists', 'Works on paper']);
    assert.equal(lens.versions[0].priorities[0].mustHave, true);
    room = await C.saveCollectionLens({ expectedRoomRevision: room.cols.revision, lensId: lens.id, label: 'Household', priorities: [] });
    assert.equal(room.cols.lenses[0].versions.length, 2);
    assert.deepEqual(room.cols.lenses[0].versions[1].priorities, []);
    assert.equal(room.cols.lenses[0].versions[0].priorities.length, 3);
    const seven = Array.from({ length: 7 }, (_, i) => ({ text: `p${i}` }));
    await rejects(() => C.saveCollectionLens({ expectedRoomRevision: room.cols.revision, lensId: lens.id, label: 'Household', priorities: seven }), 'too_many_priorities');
    await rejects(() => C.saveCollectionLens({ expectedRoomRevision: room.cols.revision, lensId: 'nope', label: 'x', priorities: [] }), 'unknown_lens');
    await rejects(() => C.saveCollectionLens({ expectedRoomRevision: room.cols.revision, label: '', priorities: [] }), 'required');
    await assert.rejects(() => C.saveCollectionLens({ expectedRoomRevision: 1, lensId: lens.id, label: 'Household', priorities: [] }), C.CollectionConflictError);
    room = await C.saveCollectionLens({ expectedRoomRevision: room.cols.revision, label: 'Second member', priorities: [{ text: 'Bold' }] });
    assert.equal(room.cols.lenses.length, 2);
  });

  // --- legacy room + audits ---------------------------------------------
  await test('legacy array-cols room and holdings are untouched and unreachable; EE and funds audits exclude collection room', async () => {
    const legacy = await createRoom({ name: 'Legacy Room', cols: [{ key: 'company', label: 'Company' }] });
    const h = await addHolding(legacy.id, { cells: { company: 'Example Co', note: 'option grant' } });
    const before = JSON.stringify((await query(`SELECT cols FROM rooms WHERE id=$1`, [legacy.id]))[0]);
    await C.ensureCollectionRoom();
    assert.equal(await C.getCollectionItem(h.id), null);
    await assert.rejects(() => C.updateCollectionItem(h.id, { expectedRevision: 1, patch: { name: 'x' } }), C.CollectionNotFoundError);
    assert.equal(JSON.stringify((await query(`SELECT cols FROM rooms WHERE id=$1`, [legacy.id]))[0]), before);
    assert.ok(Array.isArray((await query(`SELECT cols FROM rooms WHERE id=$1`, [legacy.id]))[0].cols));
    assert.equal((await C.listCollectionItems({ archived: 'any' })).some(i => i.id === h.id), false);
    await owned('Grant Option Study', { notes: 'RSU option grant vesting' });
    const audit = await buildEmploymentEquityAudit();
    assert.equal(audit.room_candidates.length, 1);
    assert.equal(audit.room_candidates[0].id, h.id);
  });

  await test('export snapshot and backup/restore round trip preserve object cols and cells', async () => {
    const item = (await C.listCollectionItems({ archived: 'any' })).find(i => i.name === 'Grant Option Study');
    const snap = await C.collectionExportSnapshot();
    assert.equal(snap.schemaVersion, 1);
    assert.ok(snap.items.length >= 1);
    const { content } = await createDatabaseBackupPayload({ includeLocalOnly: true });
    const roomBefore = await C.getCollectionRoom();
    await query(`DELETE FROM rooms WHERE cols->>'kind' = 'art_collectibles_library'`);
    assert.equal(await C.getCollectionRoom(), null);
    await restoreDatabase({ content });
    const roomAfter = await C.getCollectionRoom();
    assert.deepEqual(roomAfter.cols, roomBefore.cols);
    const back = await C.getCollectionItem(item.id);
    assert.equal(back.name, 'Grant Option Study');
    assert.equal(back.revision, item.revision);
    assert.equal((await query(`SELECT count(*)::int n FROM rooms WHERE cols->>'kind'='art_collectibles_library'`))[0].n, 1);
  });

  await test('validateCollectionCells is pure and strict', async () => {
    assert.throws(() => C.validateCollectionCells({}), C.CollectionValidationError);
    assert.throws(() => C.validateCollectionCells({ schemaVersion: 1, revision: 1, name: 'A', stage: 'sold' }), e => e.code === 'invalid_cells');
    assert.throws(() => C.validateCollectionCells({ schemaVersion: 1, revision: 1, name: 'A', stage: 'loaned' }), e => e.code === 'invalid_cells');
    assert.equal(C.normalizeDate('2024-02-29', 'd'), '2024-02-29');
    assert.throws(() => C.normalizeDate('2025-02-29', 'd'));
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exitCode = failed > 0 ? 1 : 0;
}

try {
  await withTenant(url, run);
} catch (err) {
  console.error('FATAL:', err);
  process.exitCode = 1;
} finally {
  await closeDb().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
}
