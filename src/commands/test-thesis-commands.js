import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, query, withTenant } from '../db/index.js';
import { runMigrations } from '../db/migrate.js';
import {
  appendCommandMessage,
  createCommandThread,
  getCommandThread,
} from '../models/command-conversations.js';
import { assignPrimaryThesis, listTheses, primaryThesisAssignments } from '../models/theses.js';
import { thesisPerformance } from '../reports/thesis.js';
import {
  authorizeCommandProposal,
  commandMetadata,
  planCommandProposal,
  undoCommandReceipt,
} from './service.js';

const scratch = mkdtempSync(join(tmpdir(), 'radar-thesis-commands-'));
const databaseUrl = `file:${join(scratch, 'db')}`;
const actorCapabilities = ['portfolio:apply:metadata'];

async function plan(name, input, suffix) {
  const planned = await planCommandProposal([{ name, input }], {
    originSurface: 'ask_radar',
    actorType: 'user',
    actorId: 'test-user',
    intentText: suffix,
    idempotencyKey: `thesis-test:${suffix}`,
  });
  return planned.proposal;
}

async function authorize(proposal, authorizationKind = 'explicit_imperative') {
  return authorizeCommandProposal(proposal.id, proposal.command_set_hash, {
    authorizationKind,
    actorType: 'user',
    actorId: 'test-user',
    actorCapabilities,
  });
}

try {
  await withTenant(databaseUrl, async () => {
    await runMigrations();

    const thesisMetadata = commandMetadata().commands.filter(command => command.name.startsWith('thesis.'));
    assert.equal(thesisMetadata.length, 6);
    assert.ok(thesisMetadata.every(command => command.plannerExposure));
    assert.ok(thesisMetadata.every(command => command.undoPolicy === 'inverse'));

    const thread = await createCommandThread({ title: 'Legacy cleanup' });
    await appendCommandMessage(thread.id, {
      role: 'user',
      content: 'Move every position without a thesis to Legacy.',
      result: { source: 'typed' },
    });
    const persistedThread = await getCommandThread(thread.id);
    assert.equal(persistedThread.messages.length, 1);
    assert.deepEqual(persistedThread.messages[0].result, { source: 'typed' });

    const legacyCreate = await plan('thesis.create', { name: 'Legacy / No recorded thesis' }, 'create-legacy');
    const legacyApplied = await authorize(legacyCreate);
    assert.equal(legacyApplied.status, 'applied');
    assert.equal(legacyApplied.receipt.undo.available, true);
    const legacyId = legacyApplied.receipt.commands[0].result.thesis.id;

    const activeCreate = await plan('thesis.create', { name: 'Physical Intelligence' }, 'create-active');
    const activeApplied = await authorize(activeCreate);
    const activeId = activeApplied.receipt.commands[0].result.thesis.id;

    const investments = await query(`
      INSERT INTO investments
        (company_name, status, invest_date, invested, unrealized_value, net_value, source, asset_class)
      VALUES
        ('Unclassified One', 'Live', '2024-01-01', 1000, 1200, 1200, 'manual', 'direct'),
        ('Already Classified', 'Live', '2024-01-02', 2000, 2200, 2200, 'manual', 'direct'),
        ('Unclassified Two', 'Live', '2024-01-03', 3000, 3300, 3300, 'manual', 'direct')
      RETURNING id
    `);
    const ids = investments.map(row => Number(row.id));
    await assignPrimaryThesis(ids[1], activeId);

    const bulk = await plan('thesis.assign_primary_bulk', {
      investmentIds: ids,
      thesisId: legacyId,
      onlyIfUnassigned: true,
    }, 'assign-unclassified');
    const bulkApplied = await authorize(bulk);
    assert.equal(bulkApplied.status, 'applied');
    assert.deepEqual(
      (await primaryThesisAssignments(ids)).map(item => item.thesisId),
      [legacyId, activeId, legacyId],
    );

    const inactive = await plan('thesis.set_active', {
      thesisId: legacyId,
      active: false,
      effectiveDate: '2026-08-24',
      reason: 'Historical portfolio only',
    }, 'make-legacy-inactive');
    const inactiveApplied = await authorize(inactive);
    assert.equal(inactiveApplied.status, 'applied');
    assert.deepEqual((await listTheses()).map(row => row.name), ['Physical Intelligence']);
    const allTheses = await listTheses({ includeInactive: true });
    assert.equal(allTheses.find(row => row.id === legacyId).inactive_reason, 'Historical portfolio only');
    assert.ok((await thesisPerformance()).some(row => row.thesis === 'Legacy / No recorded thesis'));

    await undoCommandReceipt(inactiveApplied.receipt.id, { actorId: 'test-user', actorCapabilities });
    assert.ok((await listTheses()).some(row => row.id === legacyId));

    await undoCommandReceipt(bulkApplied.receipt.id, { actorId: 'test-user', actorCapabilities });
    assert.deepEqual(
      (await primaryThesisAssignments(ids)).map(item => item.thesisId),
      [null, activeId, null],
    );

    const overwrite = await plan('thesis.assign_primary_bulk', {
      investmentIds: [ids[1]],
      thesisId: legacyId,
      onlyIfUnassigned: false,
    }, 'overwrite-one');
    const confirmation = await authorize(overwrite);
    assert.equal(confirmation.status, 'confirmation_required');
    const overwritten = await authorize(overwrite, 'inline_confirmation');
    assert.equal(overwritten.status, 'applied');
    assert.equal((await primaryThesisAssignments([ids[1]]))[0].thesisId, legacyId);

    await assignPrimaryThesis(ids[1], activeId);
    await assert.rejects(
      undoCommandReceipt(overwritten.receipt.id, { actorId: 'test-user', actorCapabilities }),
      error => error.code === 'COMMAND_UNDO_STALE',
    );
    assert.equal((await primaryThesisAssignments([ids[1]]))[0].thesisId, activeId);

    const destinationApplied = await authorize(await plan('thesis.create', { name: 'Move destination' }, 'create-move-destination'));
    const destinationId = destinationApplied.receipt.commands[0].result.thesis.id;
    await query('UPDATE theses SET active = FALSE, inactive_at = CURRENT_DATE WHERE id = $1', [destinationId]);
    const movePositions = await query(`
      INSERT INTO investments
        (company_name, status, invest_date, invested, unrealized_value, net_value, source, asset_class)
      VALUES
        ('Move primary 50', 'Live', '2024-02-01', 1000, 1400, 1500, 'manual', 'direct'),
        ('Move secondary', 'Live', '2024-02-02', 2000, 2500, 2600, 'manual', 'direct'),
        ('Destination already present', 'Live', '2024-02-03', 3000, 3500, 3600, 'manual', 'direct'),
        ('Move primary 100', 'Live', '2024-02-04', 4000, 4500, 4600, 'manual', 'direct')
      RETURNING id
    `);
    const [primary50Id, secondaryId, conflictId, primary100Id] = movePositions.map(row => Number(row.id));
    await query(`INSERT INTO investment_theses (investment_id, thesis_id, is_primary, weight, confidence, tagged_by)
      VALUES ($1, $2, TRUE, 50, 'manual', 'user'), ($1, $3, FALSE, 30, 'auto', 'import')`,
    [primary50Id, activeId, legacyId]);
    await query(`INSERT INTO investment_theses (investment_id, thesis_id, is_primary, weight, confidence, tagged_by)
      VALUES ($1, $2, TRUE, 100, 'manual', 'user'), ($1, $3, FALSE, 25, 'auto', 'import')`,
    [secondaryId, legacyId, activeId]);
    await query(`INSERT INTO investment_theses (investment_id, thesis_id, is_primary, weight)
      VALUES ($1, $2, TRUE, 100), ($1, $3, FALSE, 25)`,
    [conflictId, activeId, destinationId]);

    const beforeMoveReports = await thesisPerformance();
    const sourceBefore = beforeMoveReports.find(row => row.thesis === 'Physical Intelligence');
    const destinationBefore = beforeMoveReports.find(row => row.thesis === 'Move destination');
    const moveInput = { investmentId: primary50Id, sourceThesisId: activeId, destinationThesisId: destinationId };
    const moveProposal = await plan('thesis.move_attribution', moveInput, 'move-primary-50');
    const movePreview = moveProposal.previews[0];
    assert.match(movePreview.summary, /Move Move primary 50 attribution/);
    assert.match(movePreview.warnings.join(' '), /does not verify or revise the original investment rationale/i);
    assert.equal(movePreview.derivedEffects[0].weight, 50);
    assert.equal(movePreview.derivedEffects[0].portfolioEconomicsChanged, false);
    assert.equal(movePreview.derivedEffects[0].source.invested, 500);
    assert.equal(movePreview.derivedEffects[0].destination.invested, 500);
    assert.ok(movePreview.warnings.some(warning => /inactive/i.test(warning)));
    assert.equal(movePreview.after[0].attributionState.assignments.find(row => row.thesisId === destinationId).thesisActive, false);
    const confirmationRequired = await authorize(moveProposal);
    assert.equal(confirmationRequired.status, 'confirmation_required');
    const moved = await authorize(moveProposal, 'inline_confirmation');
    assert.equal(moved.status, 'applied');
    assert.equal(moved.receipt.commands[0].result.action, 'classification_attribution_move');
    assert.equal(moved.receipt.commands[0].result.rationaleVerified, false);
    assert.equal(moved.receipt.undo.available, true);
    const movedSnapshot = await query(`SELECT thesis_id, is_primary, weight, confidence, tagged_by
      FROM investment_theses WHERE investment_id = $1 ORDER BY thesis_id`, [primary50Id]);
    assert.deepEqual(movedSnapshot.map(row => ({ ...row, thesis_id: Number(row.thesis_id), weight: Number(row.weight) })), [
      { thesis_id: legacyId, is_primary: false, weight: 30, confidence: 'auto', tagged_by: 'import' },
      { thesis_id: destinationId, is_primary: true, weight: 50, confidence: 'manual', tagged_by: 'user' },
    ].sort((a, b) => a.thesis_id - b.thesis_id));
    const afterMoveReports = await thesisPerformance();
    const sourceAfter = afterMoveReports.find(row => row.thesis === 'Physical Intelligence');
    const destinationAfter = afterMoveReports.find(row => row.thesis === 'Move destination');
    assert.equal(Number(sourceBefore.total_invested) - Number(sourceAfter.total_invested), 500);
    assert.equal(Number(destinationAfter.total_invested) - Number(destinationBefore.total_invested), 500);
    assert.equal(Number((await query('SELECT invested FROM investments WHERE id = $1', [primary50Id]))[0].invested), 1000);

    const replay = await authorize(moveProposal, 'inline_confirmation');
    assert.equal(replay.status, 'applied');
    assert.equal(replay.idempotent_replay, true);
    await undoCommandReceipt(moved.receipt.id, { actorId: 'test-user', actorCapabilities });
    const restored = await query(`SELECT thesis_id, is_primary, weight, confidence, tagged_by
      FROM investment_theses WHERE investment_id = $1 ORDER BY thesis_id`, [primary50Id]);
    assert.deepEqual(restored.map(row => ({ ...row, thesis_id: Number(row.thesis_id), weight: Number(row.weight) })), [
      { thesis_id: activeId, is_primary: true, weight: 50, confidence: 'manual', tagged_by: 'user' },
      { thesis_id: legacyId, is_primary: false, weight: 30, confidence: 'auto', tagged_by: 'import' },
    ].sort((a, b) => a.thesis_id - b.thesis_id));

    const secondaryMove = await plan('thesis.move_attribution', {
      investmentId: secondaryId, sourceThesisId: activeId, destinationThesisId: destinationId,
    }, 'move-secondary');
    const secondaryApplied = await authorize(secondaryMove, 'inline_confirmation');
    assert.equal(secondaryApplied.status, 'applied');
    const secondaryTarget = await query('SELECT is_primary, weight FROM investment_theses WHERE investment_id = $1 AND thesis_id = $2', [secondaryId, destinationId]);
    assert.equal(secondaryTarget[0].is_primary, false);
    assert.equal(Number(secondaryTarget[0].weight), 25);
    await undoCommandReceipt(secondaryApplied.receipt.id, { actorId: 'test-user', actorCapabilities });

    await query(`INSERT INTO investment_theses (investment_id, thesis_id, is_primary, weight, confidence, tagged_by)
      VALUES ($1, $2, TRUE, 100, 'manual', 'test')`, [primary100Id, activeId]);
    const move100 = await plan('thesis.move_attribution', {
      investmentId: primary100Id, sourceThesisId: activeId, destinationThesisId: destinationId,
    }, 'move-primary-100');
    const applied100 = await authorize(move100, 'inline_confirmation');
    const moved100 = await query('SELECT is_primary, weight FROM investment_theses WHERE investment_id = $1 AND thesis_id = $2', [primary100Id, destinationId]);
    assert.equal(moved100[0].is_primary, true);
    assert.equal(Number(moved100[0].weight), 100);
    await undoCommandReceipt(applied100.receipt.id, { actorId: 'test-user', actorCapabilities });

    await assert.rejects(plan('thesis.move_attribution', {
      investmentId: conflictId, sourceThesisId: activeId, destinationThesisId: destinationId,
    }, 'move-existing-destination'), error => error.code === 'DESTINATION_ATTRIBUTION_EXISTS');
    const staleMove = await plan('thesis.move_attribution', moveInput, 'move-stale-preview');
    await query('UPDATE investment_theses SET weight = 51 WHERE investment_id = $1 AND thesis_id = $2', [primary50Id, activeId]);
    const stale = await authorize(staleMove, 'inline_confirmation');
    assert.equal(stale.stale, true);
    assert.equal((await query('SELECT thesis_id FROM investment_theses WHERE investment_id = $1 AND thesis_id = $2', [primary50Id, activeId])).length, 1);
  });
  console.log('Thesis commands: lifecycle, assignment, audited move, weights, report effects, stale preview, receipts, and Undo passed');
} finally {
  await closeDb();
  rmSync(scratch, { recursive: true, force: true });
}
