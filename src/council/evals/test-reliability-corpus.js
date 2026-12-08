// Offline replay of captured data through host contracts. No model/provider
// imports, no paid requests, no score targets and no writes to assessments.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hostSources, validateIntegrity } from '../integrity-contract.js';
import { scoreCouncilChoices } from '../scoring.js';
import { buildDecisionContract, buildSemanticReviewContext, actionResponse, validateSemanticReview } from '../evaluation-reliability.js';

const [inputRoot, capturedRoot] = process.argv.slice(2);
if (!inputRoot || !capturedRoot) throw Error('Usage: node test-reliability-corpus.js <frozen-input-root> <captured-production-root>');
const read = name => JSON.parse(fs.readFileSync(name, 'utf8'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const comparison = read(path.join(capturedRoot, 'comparison.json'));
const results = [];
for (const id of ['trossen', 'tended', 'soctera', 'pantheon', 'satellite-inference', 'radify-metals']) {
  const inputPath = path.join(id === 'radify-metals' ? path.join(capturedRoot, 'inputs') : inputRoot, `${id}-1-input.json`);
  const original = fs.readFileSync(inputPath);
  const packet = JSON.parse(original);
  const manifest = read(path.join(capturedRoot, `${id}-candidate-1-manifest.json`));
  assert.equal(hash(original), manifest.sourcePacketHash);
  const deal = { ...packet.deal, source_documents: packet.research.evidence.map((text, i) => ({ document_id: `frozen-${i + 1}`, filename: `frozen-${i + 1}.txt`, text })) };
  assert.equal(hash(JSON.stringify(deal)), manifest.dealHash);
  const sources = hostSources(deal, packet.lens);
  const contract = buildDecisionContract({ lens: packet.lens, deal, calibration: packet.calibration });
  assert.deepEqual(contract.rubric, packet.lens.rubric);
  assert.deepEqual(contract.theses, packet.lens.theses);
  assert.equal(contract.stage, packet.deal.round);
  const prior = comparison.rows.find(row => row.run === `${id}-candidate-1`);
  const draft = prior.drafts.at(-1).output;
  const canonical = scoreCouncilChoices(draft.dimension_scores.map(d => ({ name: d.name, likert: d.effective_likert ?? d.quality_likert })), packet.lens.rubric);
  assert.equal(canonical.totalScore, prior.rejectedDraftDiagnostic.score, 'arithmetic must stay unchanged, not match a preferred assessment');
  const reviewContext = JSON.parse(buildSemanticReviewContext({ decisionContract: contract, sources, assessment: draft }));
  assert.deepEqual(reviewContext.decision_contract, contract);
  assert.equal(reviewContext.source_registry.filter(s => s.id.startsWith('document:')).map(s => s.passages.map(p => p.text).join('')).join('\n'), packet.research.evidence.join('\n'));
  // Model failure is incomplete, never an investor Pass or permission to publish.
  let hostStatus;
  try {
    const validated = validateIntegrity(structuredClone(draft), sources);
    assert.equal(validated.integrity_receipt.semantic_review_required, true);
    const response = actionResponse(validated.next_action);
    if (validated.next_action.code === 'investigate') assert.match(response.email, /Before I decide/);
    hostStatus = 'structural pass; fresh semantic review still required';
  } catch (error) {
    assert.match(error.message, /Assessment incomplete/);
    hostStatus = error.message;
  }
  // Old reviewer output is not silently accepted under the new review contract.
  const oldReview = prior.reviews.at(-1).output;
  assert.throws(() => validateSemanticReview(oldReview, { assessment: draft, sources, decisionContract: contract }), /Assessment incomplete/);
  assert.equal(hash(fs.readFileSync(inputPath)), hash(original));
  results.push({ case: id, proxy: packet.proxy, sourcePacketHash: manifest.sourcePacketHash,
    unchangedCapturedDraftScore: canonical.totalScore, hostStatus, semanticAcceptance: 'not tested: no new model call' });
}
console.log(JSON.stringify({ mode: 'offline captured-output contracts, NOT live model evaluation', paidCalls: 0, cases: results }, null, 2));
