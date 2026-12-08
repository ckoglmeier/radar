#!/usr/bin/env node

// Integration tests for the documents + pending_intake model.
// Always uses its own migrated scratch database, including under test:local.
//
// Run: node src/models/test-documents.js

import { randomBytes, createHash } from 'crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query, withTenant, closeDb } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import { upsertInvestment } from './investments.js';
import {
  createDocument,
  documentSizeLimit,
  listDocuments,
  accessDocumentBytes,
  compactDocument,
  findBySha,
  orphanReport,
  createPendingIntake,
  getPendingIntake,
  markPendingCommitted,
  discardPendingIntake,
  expirePendingIntakeBytes,
  sweepExpiredPending,
} from './documents.js';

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

function ok(value, msg = 'expected truthy value') {
  if (!value) throw new Error(msg);
}

async function expectRejects(fn, pattern) {
  let caught = null;
  try {
    await fn();
  } catch (e) {
    caught = e;
  }
  if (!caught) throw new Error('expected function to reject');
  if (pattern && !pattern.test(caught.message)) {
    throw new Error(`expected error matching ${pattern}, got ${caught.message}`);
  }
  return caught;
}

async function cleanupCompany(company) {
  const rows = await query(`SELECT id FROM investments WHERE company_name = $1`, [company]);
  if (rows.length === 0) return;
  const ids = rows.map(r => r.id);
  await query(`DELETE FROM documents WHERE entity_type = 'investment' AND entity_id = ANY($1::text[])`, [ids.map(String)]);
  await query(`DELETE FROM investment_theses WHERE investment_id = ANY($1::int[])`, [ids]);
  await query(`DELETE FROM investments WHERE id = ANY($1::int[])`, [ids]);
}

const BASE_INVESTMENT = {
  status: 'Live',
  invested: 5000,
  unrealized_value: null,
  realized_value: null,
  net_value: null,
  multiple: null,
  investment_entity: null,
  lead: 'Apex Syndicate',
  investment_type: null,
  round: 'Seed',
  stage_bucket: null,
  market: 'AI',
  fund_name: null,
  allocation: null,
  instrument: null,
  round_size: null,
  valuation_cap_type: null,
  valuation_cap: null,
  discount: null,
  carry: null,
  share_class: null,
  source: 'test',
};

async function run() {
  const stamp = Date.now();

  await test('createDocument round-trips content byte-identical (incl. null bytes)', async () => {
    const company = `Test Documents Roundtrip ${stamp}-1`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-12',
      });

      const buf = randomBytes(4096);
      buf[0] = 0x00;
      buf[1] = 0x00;
      buf[2000] = 0x00;
      buf[4095] = 0x00;
      const shaBefore = createHash('sha256').update(buf).digest('hex');

      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'update.pdf',
        mime: 'application/pdf',
        content: buf,
        source: 'manual-upload',
      });
      eq(doc.sha256, shaBefore, 'computed sha256 matches source buffer');
      eq(doc.size_bytes, buf.length);
      eq(doc.confidentiality, 'standard');
      eq(doc.processing_policy, 'model_allowed');
      eq(doc.sync_policy, 'encrypted_backup_allowed');

      const full = await accessDocumentBytes({
        documentId: doc.id,
        purpose: 'model',
        executionMode: 'desktop',
      });
      const readBuf = Buffer.isBuffer(full.content) ? full.content : Buffer.from(full.content);
      eq(readBuf.length, buf.length, 'byte length preserved');
      const shaAfter = createHash('sha256').update(readBuf).digest('hex');
      eq(shaAfter, shaBefore, 'sha256 of read-back content matches original');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('createDocument rejects a nonexistent entity_id', async () => {
    await expectRejects(
      () => createDocument({
        entity_type: 'investment',
        entity_id: 999999999,
        filename: 'x.txt',
        mime: 'text/plain',
        content: Buffer.from('hi'),
      }),
      /not found/
    );
  });

  await test('createDocument rejects an unknown entity_type', async () => {
    await expectRejects(
      () => createDocument({
        entity_type: 'not_a_real_type',
        entity_id: 1,
        filename: 'x.txt',
        mime: 'text/plain',
        content: Buffer.from('hi'),
      }),
      /unknown entity_type/
    );
  });

  await test('createDocument enforces the driver-specific size cap', async () => {
    const company = `Test Documents SizeCap ${stamp}-2`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-13',
      });
      const big = Buffer.alloc((await documentSizeLimit()) + 1, 1);
      await expectRejects(
        () => createDocument({
          entity_type: 'investment',
          entity_id: investment.id,
          filename: 'big.bin',
          mime: 'application/octet-stream',
          content: big,
        }),
        /cap/
      );
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('createDocument rejects a supplied sha256 that does not match content', async () => {
    const company = `Test Documents ShaMismatch ${stamp}-3`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-14',
      });
      await expectRejects(
        () => createDocument({
          entity_type: 'investment',
          entity_id: investment.id,
          filename: 'x.txt',
          mime: 'text/plain',
          sha256: 'deadbeef'.repeat(8),
          content: Buffer.from('actual content'),
        }),
        /sha256 mismatch/
      );
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('legacy direct inserts may omit stored-size metadata', async () => {
    const company = `Test Documents Legacy Writer ${stamp}-14`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-25',
      });
      const content = Buffer.from('legacy direct writer fixture');
      const sha256 = createHash('sha256').update(content).digest('hex');
      const [document] = await query(`
        INSERT INTO documents
          (entity_type, entity_id, filename, mime, sha256, source, size_bytes, content)
        VALUES ('investment', $1::text, 'legacy.txt', 'text/plain', $2, 'manual-upload', $3, $4)
        RETURNING id, stored_size_bytes
      `, [investment.id, sha256, content.length, content]);
      eq(document.stored_size_bytes, null);

      const restored = await accessDocumentBytes({
        documentId: document.id,
        purpose: 'download',
        executionMode: 'desktop',
      });
      eq(Buffer.compare(Buffer.from(restored.content), content), 0);
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('processing access compacts compressible evidence and restores exact original bytes', async () => {
    const company = `Test Documents Compaction ${stamp}-11`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-22',
      });
      const content = Buffer.from('CureTrust evidence line\n'.repeat(4000));
      const originalSha = createHash('sha256').update(content).digest('hex');
      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'curetrust-evidence.txt',
        mime: 'text/plain',
        content,
      });

      const firstRead = await accessDocumentBytes({
        documentId: doc.id,
        purpose: 'model',
        executionMode: 'desktop',
      });
      eq(createHash('sha256').update(Buffer.from(firstRead.content)).digest('hex'), originalSha);

      const [stored] = await query(`
        SELECT content, content_encoding, archive_sha256, size_bytes,
               stored_size_bytes, compaction_checked_at, compacted_at
          FROM documents WHERE id = $1
      `, [doc.id]);
      eq(stored.content_encoding, 'zip-deflate-v1');
      ok(stored.archive_sha256, 'archive hash recorded');
      ok(stored.compaction_checked_at, 'compaction attempt timestamp recorded');
      ok(stored.compacted_at, 'successful compaction timestamp recorded');
      eq(Number(stored.size_bytes), content.length, 'canonical size remains the original size');
      ok(Number(stored.stored_size_bytes) < content.length * 0.9, 'stored payload clears the 10% savings threshold');
      eq(Buffer.from(stored.content).subarray(0, 2).toString(), 'PK', 'stored payload is a ZIP file');

      const restored = await accessDocumentBytes({
        documentId: doc.id,
        purpose: 'download',
        executionMode: 'desktop',
      });
      eq(Buffer.compare(Buffer.from(restored.content), content), 0, 'download restores byte-identical evidence');

      const repeated = await compactDocument(doc.id);
      eq(repeated.status, 'already_compacted', 'repeat compaction does not rewrite the archive');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('incompressible evidence stays raw when ZIP savings are below threshold', async () => {
    const company = `Test Documents Compaction Skip ${stamp}-12`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-23',
      });
      const content = randomBytes(8192);
      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'already-compressed.bin',
        mime: 'application/octet-stream',
        content,
      });

      const result = await compactDocument(doc.id);
      eq(result.status, 'skipped');
      ok(result.savings_ratio < 0.10, 'candidate did not clear the savings threshold');
      const [stored] = await query(`
        SELECT content_encoding, stored_size_bytes, compaction_checked_at, compacted_at
          FROM documents WHERE id = $1
      `, [doc.id]);
      eq(stored.content_encoding, 'identity');
      eq(Number(stored.stored_size_bytes), content.length);
      ok(stored.compaction_checked_at, 'skip is recorded to avoid repeated compression work');
      eq(stored.compacted_at, null);
      eq((await compactDocument(doc.id)).status, 'previously_skipped');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('archive corruption is rejected before evidence bytes are returned', async () => {
    const company = `Test Documents Compaction Integrity ${stamp}-13`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-24',
      });
      const content = Buffer.from('integrity fixture\n'.repeat(2000));
      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'integrity.txt',
        mime: 'text/plain',
        content,
      });
      eq((await compactDocument(doc.id)).status, 'compacted');

      const [stored] = await query(`SELECT content FROM documents WHERE id = $1`, [doc.id]);
      const corrupted = Buffer.from(stored.content);
      corrupted[Math.floor(corrupted.length / 2)] ^= 0xff;
      await query(`UPDATE documents SET content = $2 WHERE id = $1`, [doc.id, corrupted]);

      await expectRejects(
        () => accessDocumentBytes({ documentId: doc.id, purpose: 'download', executionMode: 'desktop' }),
        /archive sha256 verification failed/
      );
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('listDocuments returns metadata only, never content', async () => {
    const company = `Test Documents List ${stamp}-4`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-15',
      });
      await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'a.txt',
        mime: 'text/plain',
        content: Buffer.from('hello world'),
      });
      const rows = await listDocuments('investment', investment.id);
      eq(rows.length, 1);
      ok(!('content' in rows[0]), 'content field absent from listDocuments rows');
      eq(rows[0].filename, 'a.txt');
      ok(rows[0].sha256, 'sha256 present');
      ok(rows[0].size_bytes > 0, 'size_bytes present');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('local-only policy permits desktop processing and denies model, hosted, and backup access', async () => {
    const company = `Test Documents Policy ${stamp}-8`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-19',
      });
      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'rule-701.pdf',
        mime: 'application/pdf',
        content: Buffer.from('restricted fixture'),
        confidentiality: 'confidential_company',
        processing_policy: 'local_only',
        sync_policy: 'local_only',
        executionMode: 'desktop',
      });

      const local = await accessDocumentBytes({
        documentId: doc.id,
        purpose: 'local_processing',
        executionMode: 'desktop',
      });
      eq(Buffer.from(local.content).toString(), 'restricted fixture');
      const modelError = await expectRejects(
        () => accessDocumentBytes({ documentId: doc.id, purpose: 'model', executionMode: 'desktop' }),
        /denies model access/
      );
      eq(modelError.code, 'DOCUMENT_POLICY_DENIED');
      await expectRejects(
        () => accessDocumentBytes({ documentId: doc.id, purpose: 'download', executionMode: 'hosted' }),
        /denies hosted access/
      );
      await expectRejects(
        () => accessDocumentBytes({ documentId: doc.id, purpose: 'backup', executionMode: 'desktop' }),
        /denies backup access/
      );
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('hosted upload rejects local_only policy before storing bytes', async () => {
    const company = `Test Documents Hosted Policy ${stamp}-9`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-20',
      });
      const before = Number((await query(`SELECT COUNT(*) AS n FROM documents`))[0].n);
      await expectRejects(
        () => createDocument({
          entity_type: 'investment',
          entity_id: investment.id,
          filename: 'restricted.pdf',
          content: Buffer.from('must not persist'),
          processing_policy: 'local_only',
          sync_policy: 'local_only',
          executionMode: 'hosted',
        }),
        /desktop PGlite/
      );
      const after = Number((await query(`SELECT COUNT(*) AS n FROM documents`))[0].n);
      eq(after, before, 'rejected bytes were not stored');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('tax-sensitive policy denies support access', async () => {
    const company = `Test Documents Tax Policy ${stamp}-10`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-21',
      });
      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'tax-election.pdf',
        content: Buffer.from('tax fixture'),
        confidentiality: 'tax_sensitive',
      });
      await expectRejects(
        () => accessDocumentBytes({ documentId: doc.id, purpose: 'support', executionMode: 'desktop' }),
        /tax_sensitive/
      );
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('portfolio entities and room holdings are valid attachment targets', async () => {
    let entityId = null;
    let roomId = null;
    let holdingId = null;
    try {
      const entityRows = await query(`
        INSERT INTO portfolio_entities (legal_name, normalized_name, entity_type)
        VALUES ($1, $2, 'operating_company')
        RETURNING id
      `, [`Document Entity ${stamp}`, `document entity ${stamp}`]);
      entityId = entityRows[0].id;
      const roomRows = await query(`INSERT INTO rooms (name) VALUES ($1) RETURNING id`, [`Document Room ${stamp}`]);
      roomId = roomRows[0].id;
      const holdingRows = await query(`INSERT INTO room_holdings (room_id) VALUES ($1) RETURNING id`, [roomId]);
      holdingId = holdingRows[0].id;

      const entityDoc = await createDocument({
        entity_type: 'portfolio_entity',
        entity_id: entityId,
        filename: 'plan.pdf',
        content: Buffer.from('entity attachment'),
      });
      const holdingDoc = await createDocument({
        entity_type: 'room_holding',
        entity_id: holdingId,
        filename: 'appraisal.pdf',
        content: Buffer.from('holding attachment'),
      });
      eq(entityDoc.entity_id, entityId);
      eq(holdingDoc.entity_id, String(holdingId));
      eq((await listDocuments('portfolio_entity', entityId)).length, 1);
      eq((await listDocuments('room_holding', holdingId)).length, 1);
    } finally {
      if (holdingId) await query(`DELETE FROM documents WHERE entity_type = 'room_holding' AND entity_id = $1::text`, [holdingId]);
      if (entityId) await query(`DELETE FROM documents WHERE entity_type = 'portfolio_entity' AND entity_id = $1::text`, [entityId]);
      if (holdingId) await query(`DELETE FROM room_holdings WHERE id = $1`, [holdingId]);
      if (roomId) await query(`DELETE FROM rooms WHERE id = $1`, [roomId]);
      if (entityId) await query(`DELETE FROM portfolio_entities WHERE id = $1`, [entityId]);
    }
  });

  await test('findBySha finds the duplicate by content hash', async () => {
    const company = `Test Documents FindSha ${stamp}-5`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-16',
      });
      const content = Buffer.from('duplicate-detection-fixture');
      const doc = await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'dup.txt',
        mime: 'text/plain',
        content,
      });
      const matches = await findBySha(doc.sha256);
      ok(matches.some(m => m.id === doc.id), 'findBySha returns the created document');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('pending intake lifecycle: create -> get -> markCommitted -> get reflects status', async () => {
    const content = Buffer.from('pending intake fixture content');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const preview = { type: 'company_update', confidence: 'high', fields: { company_name: 'Acme' } };

    const created = await createPendingIntake({
      filename: 'update.md',
      mime: 'text/markdown',
      sha256,
      content,
      preview,
    });
    ok(created.id, 'pending row has an id');
    eq(created.status, 'pending');

    const fetched = await getPendingIntake(created.id);
    ok(fetched, 'getPendingIntake returns the row');
    eq(fetched.sha256, sha256);
    eq(fetched.preview.type, 'company_update');
    const readBuf = Buffer.isBuffer(fetched.content) ? fetched.content : Buffer.from(fetched.content);
    eq(readBuf.toString(), content.toString(), 'pending content round-trips');

    const createdRefs = { table: 'company_updates', id: 42 };
    await markPendingCommitted(created.id, createdRefs);

    const afterCommit = await getPendingIntake(created.id);
    ok(afterCommit, 'row still fetchable after commit');
    eq(afterCommit.status, 'committed');
    eq(afterCommit.created_refs.id, 42);
    eq(afterCommit.sha256, sha256, 'committed receipt retains the source hash');
    eq(Number(afterCommit.size_bytes), content.length, 'committed receipt retains the byte count');
    eq(afterCommit.preview.type, 'company_update', 'committed receipt retains the preview');
    const committedContent = Buffer.isBuffer(afterCommit.content)
      ? afterCommit.content
      : Buffer.from(afterCommit.content);
    eq(committedContent.length, 0, 'committed receipt clears staging bytes');
  });

  await test('discard clears staged bytes even when progressive refs require a receipt', async () => {
    const content = Buffer.from('cancelled private staging bytes');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const simple = await createPendingIntake({
      filename: 'cancel-simple.txt', mime: 'text/plain', sha256, content,
      preview: { type: 'unknown' },
    });
    eq((await discardPendingIntake(simple.id)).id, simple.id);
    eq((await query('SELECT id FROM pending_intake WHERE id = $1', [simple.id])).length, 0,
      'an unstarted preview is physically deleted');

    const partial = await createPendingIntake({
      filename: 'cancel-partial.txt', mime: 'text/plain', sha256, content,
      preview: { type: 'company_update' },
    });
    await query(`UPDATE pending_intake SET created_refs = '{"created":{"id":9}}'::jsonb WHERE id = $1`, [partial.id]);
    const result = await discardPendingIntake(partial.id);
    eq(result.id, partial.id);
    eq(result.deleted, false);
    const [receipt] = await query(`
      SELECT octet_length(content)::int AS bytes, created_refs, expires_at <= NOW() AS expired
      FROM pending_intake WHERE id = $1
    `, [partial.id]);
    eq(receipt.bytes, 0, 'cancellation clears bytes before retaining recovery refs');
    eq(receipt.expired, true, 'the cancelled receipt is eligible for cleanup');
  });

  await test('shutdown expires every uncommitted staging byte', async () => {
    const content = Buffer.from('quit cleanup canary');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const first = await createPendingIntake({
      filename: 'quit-one.txt', mime: 'text/plain', sha256, content,
      preview: { type: 'unknown' },
    });
    const second = await createPendingIntake({
      filename: 'quit-two.txt', mime: 'text/plain', sha256, content,
      preview: { type: 'unknown' },
    });
    const cleared = await expirePendingIntakeBytes();
    ok(cleared >= 2, 'shutdown reports all live pending rows');
    const rows = await query(`
      SELECT id, octet_length(content)::int AS bytes, expires_at <= NOW() AS expired
      FROM pending_intake WHERE id = ANY($1::uuid[]) ORDER BY id
    `, [[first.id, second.id]]);
    eq(rows.length, 2);
    for (const row of rows) {
      eq(row.bytes, 0);
      eq(row.expired, true);
    }
    await sweepExpiredPending();
  });

  await test('getPendingIntake returns null for an expired row', async () => {
    const content = Buffer.from('expired fixture');
    const sha256 = createHash('sha256').update(content).digest('hex');
    const created = await createPendingIntake({
      filename: 'expired.txt',
      mime: 'text/plain',
      sha256,
      content,
      preview: { type: 'unknown' },
      ttlHours: 24,
    });
    // Force it into the past directly (createPendingIntake only accepts a
    // forward TTL) so the "already expired" path is exercised.
    await query(`UPDATE pending_intake SET expires_at = NOW() - interval '1 hour' WHERE id = $1`, [created.id]);

    const fetched = await getPendingIntake(created.id);
    eq(fetched, null, 'expired row is not returned');
  });

  await test('sweepExpiredPending deletes expired pending and committed receipts', async () => {
    const content = Buffer.from('sweep fixture');
    const sha256 = createHash('sha256').update(content).digest('hex');

    const toExpire = await createPendingIntake({
      filename: 'sweep-me.txt',
      mime: 'text/plain',
      sha256,
      content,
      preview: { type: 'unknown' },
      ttlHours: 24,
    });
    await query(`UPDATE pending_intake SET expires_at = NOW() - interval '1 hour' WHERE id = $1`, [toExpire.id]);

    const committedToExpire = await createPendingIntake({
      filename: 'sweep-committed.txt',
      mime: 'text/plain',
      sha256,
      content,
      preview: { type: 'unknown' },
      ttlHours: 24,
    });
    await markPendingCommitted(committedToExpire.id, { document_id: 42 });
    await query(`UPDATE pending_intake SET expires_at = NOW() - interval '1 hour' WHERE id = $1`, [committedToExpire.id]);

    const stillValid = await createPendingIntake({
      filename: 'keep-me.txt',
      mime: 'text/plain',
      sha256,
      content,
      preview: { type: 'unknown' },
      ttlHours: 24,
    });

    const deletedCount = await sweepExpiredPending();
    ok(deletedCount >= 2, 'sweep reports both expired lifecycle states deleted');

    const goneRows = await query(`SELECT id FROM pending_intake WHERE id = $1`, [toExpire.id]);
    eq(goneRows.length, 0, 'expired row physically deleted');

    const committedGoneRows = await query(`SELECT id FROM pending_intake WHERE id = $1`, [committedToExpire.id]);
    eq(committedGoneRows.length, 0, 'expired committed receipt physically deleted');

    const keptRows = await query(`SELECT id FROM pending_intake WHERE id = $1`, [stillValid.id]);
    eq(keptRows.length, 1, 'unexpired row untouched by the sweep');
  });

  await test('orphanReport is empty on clean data', async () => {
    const company = `Test Documents Orphan ${stamp}-6`;
    try {
      const investment = await upsertInvestment({
        ...BASE_INVESTMENT,
        company_name: company,
        invest_date: '2026-07-17',
      });
      await createDocument({
        entity_type: 'investment',
        entity_id: investment.id,
        filename: 'clean.txt',
        mime: 'text/plain',
        content: Buffer.from('clean data fixture'),
      });
      const orphans = await orphanReport();
      const ours = orphans.filter(o => o.entity_type === 'investment' && o.entity_id === String(investment.id));
      eq(ours.length, 0, 'no orphans for a document whose parent row exists');
    } finally {
      await cleanupCompany(company);
    }
  });

  await test('orphanReport surfaces a document whose parent row was removed', async () => {
    const company = `Test Documents Orphan Detect ${stamp}-7`;
    const investment = await upsertInvestment({
      ...BASE_INVESTMENT,
      company_name: company,
      invest_date: '2026-07-18',
    });
    const doc = await createDocument({
      entity_type: 'investment',
      entity_id: investment.id,
      filename: 'will-be-orphaned.txt',
      mime: 'text/plain',
      content: Buffer.from('orphan fixture'),
    });
    try {
      // Bypass the "parents are never hard-deleted" convention on purpose,
      // to exercise the hygiene query itself.
      await query(`DELETE FROM investments WHERE id = $1`, [investment.id]);
      const orphans = await orphanReport();
      ok(orphans.some(o => o.id === doc.id), 'orphanReport finds the document with a missing parent');
    } finally {
      await query(`DELETE FROM documents WHERE id = $1`, [doc.id]);
      await query(`DELETE FROM investments WHERE id = $1`, [investment.id]);
    }
  });

  console.log(`\n  ${passed} passed, ${failed} failed\n`);
  process.exitCode = failed > 0 ? 1 : 0;
}

const scratch = mkdtempSync(join(tmpdir(), 'radar-documents-model-test-'));
try {
  await withTenant(`file:${join(scratch, 'db')}`, async () => {
    await runMigrations({ seedLegacyTheses: false });
    await run();
  });
} catch (err) {
  console.error('FATAL:', err);
  process.exitCode = 1;
} finally { await closeDb(); rmSync(scratch, { recursive: true, force: true }); }
