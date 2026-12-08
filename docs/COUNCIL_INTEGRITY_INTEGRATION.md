# Council integrity integration — December 8, 2026

Port of the tested b832c54→800cddc integrity delta onto core main8060c4a.
This is not a merge of the desktop engine snapshot or its unrelated features.

Adds source-owned citations/passages, typed monetary claims, evidence/action
separation, nullable unavailable ratings, dimension-boundary/reviewer guidance,
versioned provenance and fail-closed publication. Follow-up cannot overwrite a
versioned assessment through the legacy path. Parser changes retain score band
separately from next action. Scoring arithmetic, weights, caps, thresholds,
lenses, migrations, dependencies and package release version are unchanged.

The existing library compatibility boundary remains: callers select
`integrityMode: true` (or `RADAR_COUNCIL_INTEGRITY=1`). Radar app1.1.1 already
selects it for initial personalized assessments and refresh; historical legacy
callers are not silently switched by this source integration.

Only two existing helpers are exported for direct integrity regression tests.
The repair conflict preserves the original default instruction and adds the
rejected response only for the integrity schema. No earned-equity helpers or
other snapshot-only features are imported.

Verification:62 integrity tests plus existing evidence-policy/evaluation
contracts pass. Full disposable `test:local` and CI must pass before merge.
The new CI step runs integrity and existing Council contracts on every change.
No paid inference or saved-assessment writes are part of this integration.
