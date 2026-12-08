# Changelog

## 2.4.8 — 2026-10-24 (prepared locally, not published)

- Correct the reviewed after-state for thesis attribution moves to reflect the
  destination thesis lifecycle, including inactive historical destinations.
- Add a regression assertion for inactive-destination preview state.
- No registry publication, source push, live migration or app installer.

## 2.4.7 — 2026-10-24 (prepared locally, not published)

- Add a review-required thesis attribution move for one exact Direct position.
  Preserve attribution weight, primary/secondary role, and source metadata;
  preview weighted report effects; reject stale or conflicting state; record
  classification provenance; and support fingerprint-checked exact Undo.
- Allow inactive destination theses for historical classification without
  changing lifecycle, valuation, or investment rationale records.
- Verified with disposable data only. No bulk migration, manifest application,
  source push, or public release.

## 2.4.5 — 2026-10-20 (prepared locally, not published)

- Integrate Art & collectibles storage and migration094 with revision-safe
  lifecycle, documents, valuations, budgets and immutable decision history.
- Repair command/migration test expectations for the existing analysis-lens and
  collection additions. Report and investment tests now create their own
  disposable databases and synthetic theses rather than requiring a user's data.
- No registry publication, source push, live migration or app installer.

## 2.4.4-collection.2 — 2026-10-19 (local, unpublished)

- Allow a standalone reflection on a piece added directly as owned (no purchase
  decision to refer to); considering pieces still require a decision reference.

## 2.4.4-collection.1 — 2026-10-19 (local, unpublished)

- Add the Art & collectibles storage model (`src/models/collection.js`): one lazily
  created collection room, items as `room_holdings` rows, files as documents.
  Integer-cent USD money, date-only strings, compare-and-set revisions, opId
  idempotency, append-only decisions and history, budget and value reports.
- Add migration 094 (unique partial index so only one collection room can exist).
- Exclude the collection room from the Employment Equity and Funds read-only audits.
- Verified with disposable data only; no personal-data fixtures.

## 2.4.4-daffy.5 — 2026-10-17 (local, unpublished)

- Correct Earned Equity annual cash comparisons to use modeled cash periods,
  including the horizon cap and explicitly modeled post-service pay. Calculator
  version 1.2.1 records the denominator without changing stored snapshots.
- Paid gifts inherit their linked request/pledge purpose when no payment-specific
  purpose is supplied; explicit overrides remain intact.
- Verified 102 calculator cases and the Giving contract, command, timezone,
  immutable snapshot, backup/restore, DAF and workspace-isolation suites using
  disposable data. No public release or personal-data fixtures.

## 2.4.0-live-assessment.0 — 2026-09-19

Prerelease candidate; not published. This additive feature advances the Git release series from v2.3.11 to the next minor version. Package metadata is now aligned with that series (older releases retained stale 1.0.0 metadata).

- Add the independently versioned `@radar/live-assessment` 0.1.1 package: validated, source-attributed assessment changes and revision history.
- Add migration 078 for durable conversational assessment sessions and turns, atomic completion, idempotent admission, and immutable finished turns.
- Include assessment records in backup and restore.
- Preserve existing inference routes, saved Council evaluations, and scoring policy.

### Upgrade and provenance

Candidate source builds on ccb52d80251c7ad765999e2731dec56b4281c31c, which reconciles shipped migration identities and incorporates the document-compaction changes from the v2.3.11 line. Do not merge the older numbered compaction migrations into this branch. Apply migrations through the engine migration runner after backup; do not manually renumber them.

Consumers must pin the exact release commit and lockfile integrity. The candidate archive is for local validation; production packaging still requires the immutable Git pin. Stable v2.4.0 and public publication remain pending release acceptance.

Validation: shared assessment contract tests, disposable-database admission and concurrency tests, backup/restore roundtrip, app integration tests, and both app production builds. Live-provider acceptance remains pending.
