# Agents

## Agent skills

### Issue tracker

Issues live in GitHub Issues for tjsanti/Bucketeer, managed with the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Screenshots

Visual or design work: take screenshots with `npm run screenshot` (options: `-- --help`).

### Verification

Before handing back a change a user can see or use: verify it as a user in a test copy and attach the evidence to the PR, following `docs/agents/verification.md`.
