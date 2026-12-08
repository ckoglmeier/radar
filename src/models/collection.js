// Art & collectibles library storage.
//
// No new tables: one room (rooms.cols is an object envelope with
// kind 'art_collectibles_library'), one room_holdings row per item, files as
// documents attached to the holding. Every mutation is a single
// compare-and-set UPDATE on the revision stored inside the JSON; there are no
// multi-statement transactions (PGlite interleaves, Neon HTTP is stateless).

import { randomUUID } from 'crypto';
import { query } from '../db/index.js';
import { createDocument, listDocuments } from './documents.js';

export const COLLECTION_KIND = 'art_collectibles_library';
export const COLLECTION_ROOM_NAME = 'Art & collectibles';
const SCHEMA_VERSION = 1;

export const MAX_DECISIONS = 200;
export const MAX_VALUATIONS = 200;
export const MAX_HISTORY = 500;
export const MAX_LENS_VERSIONS = 50;
export const MAX_LENSES = 20;
export const MAX_PRIORITIES = 6;
const MAX_OPS = 50;
const MAX_RUNS = 50;
const MAX_NOTES = 4000;
const MAX_SHORT = 300;
const MAX_NAME = 200;
const MAX_URL = 2000;
const MAX_REASON = 2000;

const STAGES = ['considering', 'owned', 'loaned', 'sold'];
const PHOTO_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PROVENANCE = new Set(['owner_estimate', 'external_appraisal', 'accepted_research']);
const BASES = new Set(['market', 'insurance_replacement']);
const FACT_TEXT = { maker: MAX_SHORT, notes: MAX_NOTES, location: MAX_SHORT, gallery: MAX_SHORT };
const FACT_KEYS = ['name', 'maker', 'notes', 'location', 'gallery', 'sourceUrl', 'askingPriceCents', 'purchase'];
const FORBIDDEN_PATCH = ['stage', 'sale', 'loan', 'loanHistory', 'decisions', 'history', 'valuations',
  'analysis', 'revision', 'appliedOps', 'archivedAt', 'primaryPhotoDocumentId', 'schemaVersion', 'createdAt'];

export class CollectionValidationError extends Error {
  constructor(code, field, message) {
    super(message || `${code}${field ? `: ${field}` : ''}`);
    this.name = 'CollectionValidationError';
    this.code = code;
    this.field = field ?? null;
  }
}

export class CollectionConflictError extends Error {
  constructor(current) {
    super('revision_conflict');
    this.name = 'CollectionConflictError';
    this.code = 'revision_conflict';
    this.current = current;
  }
}

export class CollectionNotFoundError extends Error {
  constructor(what, id) {
    super(`${what} not found${id != null ? `: ${id}` : ''}`);
    this.name = 'CollectionNotFoundError';
    this.code = 'not_found';
  }
}

const bad = (code, field, message) => new CollectionValidationError(code, field, message);
const nowIso = () => new Date().toISOString();
const newId = () => randomUUID();

// ---------------------------------------------------------------------------
// Pure validation / normalizers
// ---------------------------------------------------------------------------

export function normalizeCents(value, field, { nullable = true } = {}) {
  if (value == null) {
    if (nullable) return null;
    throw bad('required', field, `${field} is required`);
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw bad('invalid_cents', field, `${field} must be a non-negative integer number of USD cents`);
  }
  return value;
}

export function normalizeDate(value, field, { nullable = true } = {}) {
  if (value == null || value === '') {
    if (nullable) return null;
    throw bad('required', field, `${field} is required`);
  }
  const m = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) throw bad('invalid_date', field, `${field} must be YYYY-MM-DD`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1 || probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
    throw bad('invalid_date', field, `${field} is not a real calendar date`);
  }
  return value;
}

export function normalizeText(value, field, max, { required = false } = {}) {
  if (value == null) {
    if (required) throw bad('required', field, `${field} is required`);
    return '';
  }
  if (typeof value !== 'string') throw bad('invalid_text', field, `${field} must be text`);
  const text = value.trim();
  if (required && text.length === 0) throw bad('required', field, `${field} is required`);
  if (text.length > max) throw bad('too_long', field, `${field} must be at most ${max} characters`);
  return text;
}

export function normalizeSourceUrl(value) {
  const text = normalizeText(value, 'sourceUrl', MAX_URL);
  if (!text) return '';
  let url;
  try { url = new URL(text); } catch { throw bad('invalid_url', 'sourceUrl', 'sourceUrl must be an http(s) URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw bad('invalid_url', 'sourceUrl', 'sourceUrl must be an http(s) URL');
  }
  return text;
}

function checkCurrency(input) {
  for (const key of ['currency', 'currencyCode']) {
    if (input && key in input && input[key] !== 'USD') {
      throw bad('unsupported_currency', key, 'only USD is supported');
    }
  }
}

function normalizePurchase(input, existing) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw bad('invalid_purchase', 'purchase', 'purchase must be an object');
  }
  checkCurrency(input);
  const allowed = new Set(['totalPaidCents', 'purchaseDate', 'seller', 'currency', 'currencyCode']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw bad('unknown_field', `purchase.${key}`, `unknown purchase field: ${key}`);
  }
  const base = existing || { totalPaidCents: null, purchaseDate: null, seller: '' };
  return {
    ...base,
    totalPaidCents: 'totalPaidCents' in input ? normalizeCents(input.totalPaidCents, 'purchase.totalPaidCents') : base.totalPaidCents ?? null,
    purchaseDate: 'purchaseDate' in input ? normalizeDate(input.purchaseDate, 'purchase.purchaseDate') : base.purchaseDate ?? null,
    seller: 'seller' in input ? normalizeText(input.seller, 'purchase.seller', MAX_SHORT) : base.seller ?? '',
  };
}

/** Normalize fact fields. `partial` => only keys present are returned. */
export function normalizeFactFields(input, { partial = false, existing = null } = {}) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw bad('invalid_fields', null, 'fields must be an object');
  }
  checkCurrency(input);
  for (const key of Object.keys(input)) {
    if (key === 'currency' || key === 'currencyCode') continue;
    if (FORBIDDEN_PATCH.includes(key)) throw bad('forbidden_field', key, `${key} cannot be set directly`);
    if (!FACT_KEYS.includes(key)) throw bad('unknown_field', key, `unknown field: ${key}`);
  }
  const out = {};
  const has = key => key in input;
  if (!partial || has('name')) out.name = normalizeText(input.name, 'name', MAX_NAME, { required: true });
  for (const [key, max] of Object.entries(FACT_TEXT)) {
    if (!partial || has(key)) out[key] = normalizeText(input[key], key, max);
  }
  if (!partial || has('sourceUrl')) out.sourceUrl = normalizeSourceUrl(input.sourceUrl);
  if (!partial || has('askingPriceCents')) out.askingPriceCents = normalizeCents(input.askingPriceCents, 'askingPriceCents');
  if (has('purchase')) out.purchase = normalizePurchase(input.purchase, existing?.purchase);
  return out;
}

export function normalizeValuation(input) {
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw bad('invalid_valuation', 'valuation', 'valuation must be an object');
  }
  checkCurrency(input);
  const allowed = new Set(['basis', 'amountCents', 'lowCents', 'highCents', 'asOf', 'source', 'provenance',
    'analysisId', 'supersedes', 'currency', 'currencyCode']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw bad('unknown_field', `valuation.${key}`, `unknown valuation field: ${key}`);
  }
  if (!BASES.has(input.basis)) throw bad('invalid_basis', 'basis', 'basis must be market or insurance_replacement');
  if (!PROVENANCE.has(input.provenance)) throw bad('invalid_provenance', 'provenance', 'invalid provenance');
  const amountCents = normalizeCents(input.amountCents, 'amountCents');
  const lowCents = normalizeCents(input.lowCents, 'lowCents');
  const highCents = normalizeCents(input.highCents, 'highCents');
  const isPoint = amountCents != null;
  const isRange = lowCents != null || highCents != null;
  if (isPoint === isRange) throw bad('point_xor_range', 'amountCents', 'provide either a point amount or a low/high range');
  if (isRange && (lowCents == null || highCents == null || lowCents > highCents)) {
    throw bad('invalid_range', 'lowCents', 'range needs low <= high');
  }
  const analysisId = input.analysisId == null ? null : normalizeText(input.analysisId, 'analysisId', MAX_SHORT, { required: true });
  const supersedes = input.supersedes == null ? null : normalizeText(input.supersedes, 'supersedes', MAX_SHORT, { required: true });
  return {
    basis: input.basis,
    amountCents: isPoint ? amountCents : null,
    lowCents: isRange ? lowCents : null,
    highCents: isRange ? highCents : null,
    asOf: normalizeDate(input.asOf, 'asOf', { nullable: false }),
    source: normalizeText(input.source, 'source', MAX_SHORT),
    provenance: input.provenance,
    analysisId,
    supersedes,
  };
}

/** Exact wording and order are kept; only shape is validated. */
export function normalizePriorities(list) {
  if (!Array.isArray(list)) throw bad('invalid_priorities', 'priorities', 'priorities must be a list');
  if (list.length > MAX_PRIORITIES) throw bad('too_many_priorities', 'priorities', `at most ${MAX_PRIORITIES} priorities`);
  const seen = new Set();
  return list.map((p, i) => {
    if (p == null || typeof p !== 'object') throw bad('invalid_priorities', `priorities[${i}]`, 'priority must be an object');
    if (typeof p.text !== 'string' || p.text.trim().length === 0) throw bad('required', `priorities[${i}].text`, 'priority text is required');
    if (p.text.length > MAX_SHORT) throw bad('too_long', `priorities[${i}].text`, `priority text must be at most ${MAX_SHORT} characters`);
    if (p.note != null && typeof p.note !== 'string') throw bad('invalid_text', `priorities[${i}].note`, 'note must be text');
    if ((p.note || '').length > MAX_NOTES) throw bad('too_long', `priorities[${i}].note`, 'note too long');
    const id = p.id == null ? newId() : String(p.id);
    if (seen.has(id)) throw bad('duplicate_id', `priorities[${i}].id`, 'duplicate priority id');
    seen.add(id);
    return { id, text: p.text, note: p.note ?? '', mustHave: p.mustHave === true };
  });
}

/** Structural check of a full cells object (defense in depth before every write). */
export function validateCollectionCells(cells) {
  if (cells == null || typeof cells !== 'object' || Array.isArray(cells)) throw bad('invalid_cells', null, 'cells must be an object');
  if (cells.schemaVersion !== SCHEMA_VERSION) throw bad('invalid_cells', 'schemaVersion', 'unsupported schemaVersion');
  if (!Number.isSafeInteger(cells.revision) || cells.revision < 1) throw bad('invalid_cells', 'revision', 'bad revision');
  normalizeText(cells.name, 'name', MAX_NAME, { required: true });
  if (!STAGES.includes(cells.stage)) throw bad('invalid_stage', 'stage', 'unknown stage');
  normalizeCents(cells.askingPriceCents, 'askingPriceCents');
  if (cells.purchase) {
    normalizeCents(cells.purchase.totalPaidCents, 'purchase.totalPaidCents');
    normalizeDate(cells.purchase.purchaseDate, 'purchase.purchaseDate');
  }
  if (cells.stage === 'sold') {
    if (!cells.sale) throw bad('invalid_cells', 'sale', 'sold item needs a sale');
    normalizeCents(cells.sale.salePriceCents, 'sale.salePriceCents', { nullable: false });
    normalizeDate(cells.sale.saleDate, 'sale.saleDate', { nullable: false });
  } else if (cells.sale) throw bad('invalid_cells', 'sale', 'only sold items carry a sale');
  if (cells.stage === 'loaned' !== !!cells.loan) throw bad('invalid_cells', 'loan', 'loan must exist exactly when loaned');
  if (cells.decisions?.length > MAX_DECISIONS) throw bad('limit_reached', 'decisions', `decisions are limited to ${MAX_DECISIONS}`);
  if (cells.valuations?.length > MAX_VALUATIONS) throw bad('limit_reached', 'valuations', `valuations are limited to ${MAX_VALUATIONS}`);
  if (cells.history?.length > MAX_HISTORY) throw bad('limit_reached', 'history', `history is limited to ${MAX_HISTORY}`);
  return cells;
}

// ---------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------

function parse(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === 'string') { try { return JSON.parse(value); } catch { return fallback; } }
  return value;
}

function itemFromRow(row, documents) {
  const cells = parse(row.cells, {});
  const item = { id: Number(row.id), roomId: Number(row.room_id), createdAt: row.created_at, updatedAt: row.updated_at, ...cells };
  if (documents) item.documents = documents;
  return item;
}

function roomFromRow(row) {
  if (!row) return null;
  return { ...row, cols: parse(row.cols, {}) };
}

function itemId(id) {
  const n = Number(id);
  if (!Number.isSafeInteger(n) || n < 1) throw new CollectionNotFoundError('collection item', id);
  return n;
}

export async function getCollectionRoom() {
  const rows = await query(`SELECT * FROM rooms WHERE cols->>'kind' = $1 LIMIT 1`, [COLLECTION_KIND]);
  return roomFromRow(rows[0]);
}

export async function ensureCollectionRoom() {
  const existing = await getCollectionRoom();
  if (existing) return existing;
  const cols = { schemaVersion: SCHEMA_VERSION, kind: COLLECTION_KIND, revision: 1, budgets: {}, lenses: [] };
  await query(`
    INSERT INTO rooms (name, cols) VALUES ($1, $2::jsonb)
    ON CONFLICT ((cols->>'kind')) WHERE cols->>'kind' = 'art_collectibles_library' DO NOTHING
  `, [COLLECTION_ROOM_NAME, JSON.stringify(cols)]);
  return getCollectionRoom();
}

async function loadRow(id) {
  const n = itemId(id);
  const rows = await query(`
    SELECT h.* FROM room_holdings h JOIN rooms r ON r.id = h.room_id
    WHERE h.id = $1 AND r.cols->>'kind' = $2 LIMIT 1
  `, [n, COLLECTION_KIND]);
  if (rows.length === 0) throw new CollectionNotFoundError('collection item', id);
  return rows[0];
}

export async function getCollectionItem(id) {
  let row;
  try { row = await loadRow(id); } catch (e) { if (e instanceof CollectionNotFoundError) return null; throw e; }
  return itemFromRow(row, await listDocuments('room_holding', String(row.id)));
}

function checkRevision(expected) {
  if (!Number.isSafeInteger(expected) || expected < 1) {
    throw bad('invalid_revision', 'expectedRevision', 'expectedRevision is required');
  }
}

function pushBounded(cells, key, entry, max) {
  const list = Array.isArray(cells[key]) ? cells[key] : [];
  if (list.length >= max) throw bad('limit_reached', key, `${key} is limited to ${max} entries`);
  cells[key] = [...list, entry];
}

function addHistory(cells, type, from, to, detail = {}) {
  pushBounded(cells, 'history', { id: newId(), at: nowIso(), type, from, to, detail }, MAX_HISTORY);
}

function addDecision(cells, type, { reason = '', analysisId = null, refersTo = null } = {}) {
  const decision = { id: newId(), at: nowIso(), type, reason, analysisId, refersTo };
  pushBounded(cells, 'decisions', decision, MAX_DECISIONS);
  return decision;
}

function cleanReason(reason) { return normalizeText(reason, 'reason', MAX_REASON); }
function cleanAnalysisId(id) { return id == null ? null : normalizeText(id, 'analysisId', MAX_SHORT, { required: true }); }

/**
 * Load -> mutate in JS -> single CAS UPDATE.
 * `mutate(cells, row)` edits a deep copy and may return nothing.
 * opId: if already applied, return the current item unchanged.
 */
async function mutateItem(id, { expectedRevision, opId = null }, mutate) {
  checkRevision(expectedRevision);
  if (opId != null && (typeof opId !== 'string' || opId.length === 0 || opId.length > 200)) {
    throw bad('invalid_op_id', 'opId', 'opId must be a short string');
  }
  const row = await loadRow(id);
  const current = parse(row.cells, {});
  if (opId && Array.isArray(current.appliedOps) && current.appliedOps.includes(opId)) {
    return itemFromRow(row, await listDocuments('room_holding', String(row.id)));
  }
  if (current.revision !== expectedRevision) throw new CollectionConflictError(itemFromRow(row));
  const next = structuredClone(current);
  await mutate(next, row);
  next.revision = current.revision + 1;
  if (opId) next.appliedOps = [...(next.appliedOps || []), opId].slice(-MAX_OPS);
  validateCollectionCells(next);
  const rows = await query(`
    UPDATE room_holdings SET cells = $1::jsonb, updated_at = NOW()
    WHERE id = $2 AND room_id = $3 AND (cells->>'revision')::int = $4
    RETURNING *
  `, [JSON.stringify(next), row.id, row.room_id, expectedRevision]);
  if (rows.length === 0) {
    const latest = await loadRow(id);
    throw new CollectionConflictError(itemFromRow(latest));
  }
  return itemFromRow(rows[0], await listDocuments('room_holding', String(rows[0].id)));
}

function invalidTransition(action, stage) {
  return bad('invalid_transition', 'stage', `cannot ${action} an item that is ${stage}`);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function allItems({ compact = false, room: suppliedRoom } = {}) {
  const room = suppliedRoom || await getCollectionRoom();
  if (!room) return [];
  const projection = compact
    ? `id, room_id, created_at, updated_at, cells - ARRAY['history','decisions','loanHistory','analysis','appliedOps'] AS cells`
    : '*';
  const rows = await query(`SELECT ${projection} FROM room_holdings WHERE room_id = $1 ORDER BY id ASC`, [room.id]);
  return rows.map(r => itemFromRow(r));
}

export async function listCollectionItems({ view = 'all', archived = false, q, compact = false } = {}) {
  if (!['portfolio', 'opportunities', 'all'].includes(view)) throw bad('invalid_view', 'view', 'unknown view');
  if (![true, false, 'any'].includes(archived)) throw bad('invalid_archived', 'archived', 'archived must be true, false or any');
  const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
  const items = (await allItems({ compact })).filter(item => {
    if (view === 'portfolio' && item.stage === 'considering') return false;
    if (view === 'opportunities' && item.stage !== 'considering') return false;
    if (archived !== 'any' && Boolean(item.archivedAt) !== archived) return false;
    if (!needle) return true;
    return ['name', 'maker', 'location', 'gallery', 'notes'].some(k => String(item[k] || '').toLowerCase().includes(needle));
  });
  return items.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt) || b.id - a.id);
}

// ---------------------------------------------------------------------------
// Item lifecycle
// ---------------------------------------------------------------------------

export async function createCollectionItem({ stage, fields, opId } = {}) {
  if (stage !== 'owned' && stage !== 'considering') throw bad('invalid_stage', 'stage', 'stage must be owned or considering');
  if (opId != null && (typeof opId !== 'string' || !opId || opId.length > 200)) throw bad('invalid_op_id', 'opId', 'opId must be a short string');
  const facts = normalizeFactFields(fields ?? {});
  const room = await ensureCollectionRoom();
  const at = nowIso();
  const cells = {
    schemaVersion: SCHEMA_VERSION, revision: 1, createdAt: at,
    name: facts.name, maker: facts.maker ?? '', notes: facts.notes ?? '', location: facts.location ?? '',
    gallery: facts.gallery ?? '', sourceUrl: facts.sourceUrl ?? '',
    stage, archivedAt: null, primaryPhotoDocumentId: null,
    askingPriceCents: facts.askingPriceCents ?? null,
    purchase: facts.purchase ?? { totalPaidCents: null, purchaseDate: null, seller: '' },
    sale: null, loan: null, loanHistory: [], valuations: [], decisions: [],
    history: [{ id: newId(), at, type: 'created', from: null, to: stage, detail: {} }],
    analysis: { latest: null, runs: [] },
    appliedOps: opId ? [opId] : [],
  };
  validateCollectionCells(cells);
  // Single statement: idempotent on opId, otherwise plain insert.
  const rows = await query(`
    INSERT INTO room_holdings (room_id, investment_id, cells)
    SELECT $1, NULL, $2::jsonb
    WHERE $3::text IS NULL OR NOT EXISTS (
      SELECT 1 FROM room_holdings WHERE room_id = $1 AND cells->'appliedOps' ? $3::text)
    RETURNING *
  `, [room.id, JSON.stringify(cells), opId ?? null]);
  if (rows.length > 0) return itemFromRow(rows[0], []);
  const dup = await query(`SELECT * FROM room_holdings WHERE room_id = $1 AND cells->'appliedOps' ? $2::text LIMIT 1`, [room.id, opId]);
  return itemFromRow(dup[0], await listDocuments('room_holding', String(dup[0].id)));
}

export function updateCollectionItem(id, { expectedRevision, patch } = {}) {
  return mutateItem(id, { expectedRevision }, cells => {
    if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) throw bad('invalid_fields', 'patch', 'patch must be an object');
    const facts = normalizeFactFields(patch, { partial: true, existing: cells });
    if (Object.keys(facts).length === 0) throw bad('empty_patch', 'patch', 'nothing to change');
    if ('location' in facts && cells.stage === 'loaned') throw bad('loaned_location', 'location', 'edit the loan to change location while loaned');
    Object.assign(cells, facts);
  });
}

export function buyCollectionItem(id, { expectedRevision, opId, purchase, reason, analysisId } = {}) {
  return mutateItem(id, { expectedRevision, opId }, cells => {
    if (cells.stage !== 'considering' || cells.archivedAt) throw invalidTransition('buy', cells.archivedAt ? 'archived' : cells.stage);
    if (purchase != null) cells.purchase = normalizePurchase(purchase, cells.purchase);
    cells.stage = 'owned';
    addDecision(cells, 'bought', { reason: cleanReason(reason), analysisId: cleanAnalysisId(analysisId) });
    addHistory(cells, 'stage', 'considering', 'owned');
  });
}

export function passCollectionItem(id, { expectedRevision, opId, reason, analysisId } = {}) {
  return mutateItem(id, { expectedRevision, opId }, cells => {
    if (cells.stage !== 'considering' || cells.archivedAt) throw invalidTransition('pass on', cells.archivedAt ? 'archived' : cells.stage);
    cells.archivedAt = nowIso();
    addDecision(cells, 'passed', { reason: cleanReason(reason), analysisId: cleanAnalysisId(analysisId) });
    addHistory(cells, 'archive', cells.stage, cells.stage, { via: 'pass' });
  });
}

export function archiveCollectionItem(id, { expectedRevision } = {}) {
  return mutateItem(id, { expectedRevision }, cells => {
    if (cells.archivedAt) throw bad('invalid_transition', 'archivedAt', 'item is already archived');
    cells.archivedAt = nowIso();
    addHistory(cells, 'archive', cells.stage, cells.stage);
  });
}

export function restoreCollectionItem(id, { expectedRevision, opId } = {}) {
  return mutateItem(id, { expectedRevision, opId }, cells => {
    if (!cells.archivedAt) throw bad('invalid_transition', 'archivedAt', 'item is not archived');
    const lastDecision = [...(cells.decisions || [])].reverse().find(d => d.type === 'passed' || d.type === 'restored');
    cells.archivedAt = null;
    if (cells.stage === 'considering' && lastDecision?.type === 'passed') {
      addDecision(cells, 'restored', { refersTo: lastDecision.id });
    }
    addHistory(cells, 'restore', cells.stage, cells.stage);
  });
}

function normalizeLoanFields({ borrower, location, dueBack }) {
  return {
    borrower: normalizeText(borrower, 'borrower', MAX_SHORT, { required: true }),
    location: normalizeText(location, 'location', MAX_SHORT, { required: true }),
    dueBack: normalizeDate(dueBack, 'dueBack', { nullable: false }),
  };
}

export function startCollectionLoan(id, { expectedRevision, opId, borrower, location, dueBack } = {}) {
  return mutateItem(id, { expectedRevision, opId }, cells => {
    if (cells.stage !== 'owned') throw invalidTransition('loan', cells.stage);
    const fields = normalizeLoanFields({ borrower, location, dueBack });
    cells.loan = { id: newId(), ...fields, startedAt: nowIso(), previousLocation: cells.location ?? '', edits: [] };
    cells.location = fields.location;
    cells.stage = 'loaned';
    addHistory(cells, 'stage', 'owned', 'loaned', { borrower: fields.borrower });
  });
}

export function editCollectionLoan(id, { expectedRevision, borrower, location, dueBack } = {}) {
  return mutateItem(id, { expectedRevision }, cells => {
    if (cells.stage !== 'loaned') throw invalidTransition('edit the loan of', cells.stage);
    const fields = normalizeLoanFields({ borrower, location, dueBack });
    const previous = { borrower: cells.loan.borrower, location: cells.loan.location, dueBack: cells.loan.dueBack };
    cells.loan = { ...cells.loan, ...fields, edits: [...(cells.loan.edits || []), { at: nowIso(), previous }] };
    cells.location = fields.location;
    addHistory(cells, 'loan_edit', 'loaned', 'loaned', { previous });
  });
}

function endLoan(cells, reason) {
  const ended = { ...cells.loan, endedAt: nowIso(), endReason: reason };
  cells.loanHistory = [...(cells.loanHistory || []), ended];
  cells.location = cells.loan.previousLocation ?? '';
  cells.loan = null;
}

export function returnCollectionLoan(id, { expectedRevision, opId } = {}) {
  return mutateItem(id, { expectedRevision, opId }, cells => {
    if (cells.stage !== 'loaned') throw invalidTransition('return', cells.stage);
    endLoan(cells, 'returned');
    cells.stage = 'owned';
    addHistory(cells, 'stage', 'loaned', 'owned');
  });
}

export function sellCollectionItem(id, { expectedRevision, opId, salePriceCents, saleDate, reason } = {}) {
  return mutateItem(id, { expectedRevision, opId }, cells => {
    if (cells.stage !== 'owned' && cells.stage !== 'loaned') throw invalidTransition('sell', cells.stage);
    const price = normalizeCents(salePriceCents, 'salePriceCents', { nullable: false });
    const date = normalizeDate(saleDate, 'saleDate', { nullable: false });
    const from = cells.stage;
    if (from === 'loaned') endLoan(cells, 'sold');
    cells.sale = { salePriceCents: price, saleDate: date, recordedAt: nowIso(), corrections: [] };
    cells.stage = 'sold';
    addDecision(cells, 'sold', { reason: cleanReason(reason) });
    addHistory(cells, 'stage', from, 'sold');
  });
}

export function correctCollectionSale(id, { expectedRevision, salePriceCents, saleDate, note } = {}) {
  return mutateItem(id, { expectedRevision }, cells => {
    if (cells.stage !== 'sold') throw invalidTransition('correct the sale of', cells.stage);
    const price = normalizeCents(salePriceCents, 'salePriceCents', { nullable: false });
    const date = normalizeDate(saleDate, 'saleDate', { nullable: false });
    const text = normalizeText(note, 'note', MAX_REASON);
    const previous = { salePriceCents: cells.sale.salePriceCents, saleDate: cells.sale.saleDate };
    cells.sale = { ...cells.sale, salePriceCents: price, saleDate: date,
      corrections: [...(cells.sale.corrections || []), { id: newId(), at: nowIso(), previous, note: text }] };
    const sold = [...(cells.decisions || [])].reverse().find(d => d.type === 'sold');
    addDecision(cells, 'correction', { reason: text, refersTo: sold?.id ?? null });
    addHistory(cells, 'sale_correction', 'sold', 'sold', { previous });
  });
}

export function addCollectionValuation(id, { expectedRevision, valuation } = {}) {
  return mutateItem(id, { expectedRevision }, cells => {
    const v = normalizeValuation(valuation);
    if (v.supersedes) {
      const target = (cells.valuations || []).find(x => x.id === v.supersedes);
      if (!target) throw bad('unknown_supersedes', 'supersedes', 'superseded valuation not found');
      if (target.basis !== v.basis) throw bad('basis_mismatch', 'supersedes', 'can only supersede a valuation of the same basis');
    }
    pushBounded(cells, 'valuations', { id: newId(), ...v, recordedAt: nowIso() }, MAX_VALUATIONS);
  });
}

export function addCollectionReflection(id, { expectedRevision, decisionId, text } = {}) {
  return mutateItem(id, { expectedRevision }, cells => {
    const body = normalizeText(text, 'text', MAX_REASON, { required: true });
    // A piece added directly as owned has no recorded purchase decision; its
    // reflection stands alone rather than inventing one.
    if (decisionId == null) {
      if (cells.stage === 'considering') throw bad('invalid_transition', 'decisionId', 'reflections apply to acquired pieces');
    } else if (!(cells.decisions || []).some(d => d.id === decisionId)) {
      throw bad('unknown_decision', 'decisionId', 'decision not found');
    }
    addDecision(cells, 'reflection', { reason: body, refersTo: decisionId ?? null });
  });
}

export async function setCollectionPrimaryPhoto(id, { expectedRevision, documentId } = {}) {
  const row = await loadRow(id);
  let docId = null;
  if (documentId != null) {
    docId = Number(documentId);
    if (!Number.isSafeInteger(docId)) throw bad('invalid_document', 'documentId', 'documentId must be a document id');
    const docs = await query(`SELECT id, entity_type, entity_id, mime FROM documents WHERE id = $1`, [docId]);
    const doc = docs[0];
    if (!doc) throw bad('invalid_document', 'documentId', 'document not found');
    if (doc.entity_type !== 'room_holding' || String(doc.entity_id) !== String(row.id)) {
      throw bad('invalid_document', 'documentId', 'document is not attached to this item');
    }
    if (!PHOTO_MIMES.has(String(doc.mime || '').toLowerCase())) {
      throw bad('invalid_photo_type', 'documentId', 'photo must be jpeg, png or webp');
    }
  }
  return mutateItem(id, { expectedRevision }, cells => {
    const previous = cells.primaryPhotoDocumentId ?? null;
    cells.primaryPhotoDocumentId = docId;
    addHistory(cells, 'photo', previous, docId);
  });
}

export async function attachCollectionDocument(id, { filename, mime, content, processing_policy = 'local_only',
  sync_policy = 'encrypted_backup_allowed', executionMode, sha256, confidentiality, source } = {}) {
  const row = await loadRow(id);
  const name = normalizeText(filename, 'filename', 255, { required: true });
  if (content == null) throw bad('required', 'content', 'content is required');
  return createDocument({
    entity_type: 'room_holding', entity_id: String(row.id), filename: name,
    mime: mime ?? null, content, processing_policy, sync_policy, executionMode,
    ...(sha256 ? { sha256 } : {}), ...(confidentiality ? { confidentiality } : {}), ...(source ? { source } : {}),
  });
}

const DOC_META = `id, filename, mime, sha256, source, size_bytes, stored_size_bytes, content_encoding,
  archive_sha256, compaction_checked_at, compacted_at, confidentiality, processing_policy, sync_policy, created_at`;

/** System write with a user-visible audit event; CAS retried internally, no caller revision. */
export async function setCollectionDocumentProcessingPolicy(id, { documentId, processingPolicy } = {}) {
  if (processingPolicy !== 'local_only' && processingPolicy !== 'model_allowed') {
    throw bad('invalid_policy', 'processingPolicy', 'processingPolicy must be local_only or model_allowed');
  }
  const docId = Number(documentId);
  if (!Number.isSafeInteger(docId)) throw bad('invalid_document', 'documentId', 'documentId must be a document id');
  const row = await loadRow(id);
  const docs = await query(`SELECT ${DOC_META} FROM documents WHERE id = $1`, [docId]);
  const doc = docs[0];
  if (!doc) throw bad('invalid_document', 'documentId', 'document not found');
  const attached = await query(`SELECT 1 FROM documents WHERE id = $1 AND entity_type = 'room_holding' AND entity_id = $2::text`, [docId, String(row.id)]);
  if (attached.length === 0) throw bad('invalid_document', 'documentId', 'document is not attached to this item');
  const from = doc.processing_policy;
  if (from === processingPolicy) return doc;
  for (let attempt = 0; attempt < 3; attempt++) {
    const fresh = parse((await loadRow(id)).cells, {});
    try {
      await mutateItem(id, { expectedRevision: fresh.revision }, cells => {
        addHistory(cells, 'document_policy', null, null, { documentId: docId, from, to: processingPolicy });
      });
      break;
    } catch (e) {
      if (!(e instanceof CollectionConflictError) || attempt === 2) throw e;
    }
  }
  const updated = await query(`UPDATE documents SET processing_policy = $1 WHERE id = $2 RETURNING ${DOC_META}`, [processingPolicy, docId]);
  return updated[0];
}

function analysisRef(input) {
  if (input == null || typeof input !== 'object') throw bad('invalid_analysis', 'analysis', 'analysis reference required');
  return {
    analysisId: normalizeText(input.analysisId, 'analysisId', MAX_SHORT, { required: true }),
    documentId: Number.isSafeInteger(input.documentId) ? input.documentId : (() => { throw bad('invalid_document', 'documentId', 'documentId required'); })(),
    createdAt: normalizeText(input.createdAt, 'createdAt', 64, { required: true }),
    status: normalizeText(input.status, 'status', 40, { required: true }),
    inputFingerprint: normalizeText(input.inputFingerprint, 'inputFingerprint', 200),
  };
}

/** Pointer-only write; never bumps the item revision. Retries on concurrent pointer writes. */
export async function recordCollectionAnalysis(id, input = {}) {
  const ref = analysisRef(input);
  for (let attempt = 0; attempt < 6; attempt++) {
    const row = await loadRow(id);
    const docs = await query(`SELECT entity_type, entity_id FROM documents WHERE id = $1`, [ref.documentId]);
    if (!docs[0] || docs[0].entity_type !== 'room_holding' || String(docs[0].entity_id) !== String(row.id)) {
      throw bad('invalid_document', 'documentId', 'analysis document is not attached to this item');
    }
    const analysis = parse(row.cells, {}).analysis || { latest: null, runs: [] };
    const runs = (analysis.runs || []).filter(r => r.analysisId !== ref.analysisId);
    runs.push(ref);
    const keepLatest = ref.status === 'failed' && analysis.latest && analysis.latest.status !== 'failed';
    const next = { ...analysis, latest: keepLatest ? analysis.latest : ref, runs: runs.slice(-MAX_RUNS) };
    const rows = await query(`
      UPDATE room_holdings
      SET cells = jsonb_set(cells, '{analysis}', $1::jsonb), updated_at = NOW()
      WHERE id = $2 AND COALESCE(cells->'analysis', 'null'::jsonb) = $3::jsonb
      RETURNING *
    `, [JSON.stringify(next), row.id, JSON.stringify(parse(row.cells, {}).analysis ?? null)]);
    if (rows.length > 0) return itemFromRow(rows[0], await listDocuments('room_holding', String(rows[0].id)));
  }
  throw new CollectionConflictError(itemFromRow(await loadRow(id)));
}

// ---------------------------------------------------------------------------
// Room: budgets and lenses
// ---------------------------------------------------------------------------

async function mutateRoom(expectedRoomRevision, mutate) {
  checkRevision(expectedRoomRevision);
  const room = await ensureCollectionRoom();
  const current = room.cols;
  if (current.revision !== expectedRoomRevision) throw new CollectionConflictError(room);
  const next = structuredClone(current);
  mutate(next);
  next.revision = current.revision + 1;
  const rows = await query(`
    UPDATE rooms SET cols = $1::jsonb, updated_at = NOW()
    WHERE id = $2 AND cols->>'kind' = $3 AND (cols->>'revision')::int = $4
    RETURNING *
  `, [JSON.stringify(next), room.id, COLLECTION_KIND, expectedRoomRevision]);
  if (rows.length === 0) throw new CollectionConflictError(await getCollectionRoom());
  return roomFromRow(rows[0]);
}

function normalizeYear(year) {
  const text = String(year);
  if (!/^\d{4}$/.test(text)) throw bad('invalid_year', 'year', 'year must be four digits');
  return text;
}

export async function setCollectionBudget(year, { expectedRoomRevision, amountCents } = {}) {
  const y = normalizeYear(year);
  const amount = normalizeCents(amountCents, 'amountCents');
  return mutateRoom(expectedRoomRevision, cols => {
    cols.budgets = { ...(cols.budgets || {}) };
    if (amount == null) delete cols.budgets[y];
    else cols.budgets[y] = { amountCents: amount, updatedAt: nowIso() };
  });
}

export async function saveCollectionLens({ expectedRoomRevision, lensId, label, priorities } = {}) {
  const cleanLabel = normalizeText(label, 'label', 100, { required: true });
  const list = normalizePriorities(priorities);
  return mutateRoom(expectedRoomRevision, cols => {
    const lenses = Array.isArray(cols.lenses) ? [...cols.lenses] : [];
    let lens = lensId != null ? lenses.find(l => l.id === lensId) : null;
    if (lensId != null && !lens) throw bad('unknown_lens', 'lensId', 'lens not found');
    if (!lens) {
      if (lenses.length >= MAX_LENSES) throw bad('limit_reached', 'lenses', `at most ${MAX_LENSES} lenses`);
      lens = { id: newId(), label: cleanLabel, versions: [] };
      lenses.push(lens);
    }
    if (lens.versions.length >= MAX_LENS_VERSIONS) throw bad('limit_reached', 'versions', `a lens keeps at most ${MAX_LENS_VERSIONS} versions`);
    const version = (lens.versions.at(-1)?.version ?? 0) + 1;
    lens.label = cleanLabel;
    lens.versions = [...lens.versions, { version, savedAt: nowIso(), priorities: list }];
    cols.lenses = lenses.map(l => (l.id === lens.id ? lens : l));
  });
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

const ACQUIRED = new Set(['owned', 'loaned', 'sold']);

export async function getCollectionBudget(year) {
  const y = normalizeYear(year);
  const room = await getCollectionRoom();
  const budget = room?.cols?.budgets?.[y]?.amountCents ?? null;
  return budgetForItems(y, budget, await allItems({ compact: true, room }));
}

function budgetForItems(y, budget, all) {
  const items = all.filter(i => ACQUIRED.has(i.stage));
  const purchases = [];
  const noCost = [];
  const noDate = [];
  let spentCents = 0;
  for (const item of items) {
    const p = item.purchase || {};
    const date = typeof p.purchaseDate === 'string' ? p.purchaseDate : null;
    if (!date) { noDate.push(item.id); if (p.totalPaidCents == null) noCost.push(item.id); continue; }
    if (!date.startsWith(`${y}-`)) continue;
    if (p.totalPaidCents == null) noCost.push(item.id); else spentCents += p.totalPaidCents;
    purchases.push({ id: item.id, name: item.name, stage: item.stage, archived: Boolean(item.archivedAt),
      purchaseDate: date, totalPaidCents: p.totalPaidCents ?? null });
  }
  return {
    year: Number(y), budgetCents: budget, spentCents,
    remainingCents: budget == null ? null : Math.max(0, budget - spentCents),
    overBy: budget != null && spentCents > budget ? spentCents - budget : null,
    purchases, missing: { noCost, noDate },
  };
}

function latestValuation(item, basis) {
  const all = Array.isArray(item.valuations) ? item.valuations : [];
  const superseded = new Set(all.map(v => v.supersedes).filter(Boolean));
  const live = all.filter(v => v.basis === basis && !superseded.has(v.id));
  if (live.length === 0) return null;
  return live.reduce((best, v) => (v.asOf >= best.asOf ? v : best));
}

function sumValuations(items, basis) {
  const out = { pointCents: 0, lowCents: 0, highCents: 0, pointItems: 0, rangeItems: 0, itemsWithValue: 0,
    itemsWithoutValue: 0, withoutValueIds: [], oldestAsOf: null };
  for (const item of items) {
    const v = latestValuation(item, basis);
    if (!v) { out.itemsWithoutValue++; out.withoutValueIds.push(item.id); continue; }
    out.itemsWithValue++;
    if (v.amountCents != null) { out.pointCents += v.amountCents; out.pointItems++; }
    else { out.lowCents += v.lowCents; out.highCents += v.highCents; out.rangeItems++; }
    if (out.oldestAsOf == null || v.asOf < out.oldestAsOf) out.oldestAsOf = v.asOf;
  }
  out.totalLowCents = out.pointCents + out.lowCents;
  out.totalHighCents = out.pointCents + out.highCents;
  return out;
}

export async function collectionValueSummary() {
  return valueForItems(await allItems({ compact: true }));
}

function valueForItems(items) {
  const held = items.filter(i => i.stage === 'owned' || i.stage === 'loaned');
  return { ...sumValuations(held, 'market'), insurance: sumValuations(held, 'insurance_replacement') };
}

// Same value/budget formulas as detail reports; histories and analysis packets
// never cross the DB boundary just to compute the Home strip. Archived value
// and budget semantics intentionally match the existing reports.
export async function collectionHomeSummary(year) {
  const y = normalizeYear(year);
  const [room] = await query(`SELECT id, cols->'budgets' AS budgets FROM rooms WHERE cols->>'kind' = $1 LIMIT 1`, [COLLECTION_KIND]);
  if (!room) return null;
  const items = await allItems({ compact: true, room });
  const count = stage => items.filter(item => !item.archivedAt && item.stage === stage).length;
  const budget = budgetForItems(y, parse(room.budgets, {})?.[y]?.amountCents ?? null, items);
  return { held: count('owned') + count('loaned'), loaned: count('loaned'), considering: count('considering'),
    value: valueForItems(items), year, spentCents: budget.spentCents, budgetCents: budget.budgetCents };
}

export async function collectionExportSnapshot() {
  const room = await getCollectionRoom();
  const items = room ? await allItems() : [];
  const documents = [];
  const withDocs = [];
  for (const item of items) {
    const docs = await listDocuments('room_holding', String(item.id));
    documents.push(...docs.map(d => ({ ...d, itemId: item.id })));
    withDocs.push({ ...item, documents: docs });
  }
  return { schemaVersion: SCHEMA_VERSION, exportedAt: nowIso(), room, items: withDocs, documents };
}
