# review-ledger

A Claude Code plugin that turns one-way code review into a converging loop. Claude authors, Codex reviews with a configurable model, and a per-repo ledger gives every finding an id, forces the author to answer each one (`fix` / `reject` / `dispute` / `defer`), resumes the *same* reviewer thread every round, and stops at a hard round cap. One-way review loops were measured at 10–20 rounds; the ledger loop converges in 2–3.

## Install

```bash
claude plugin marketplace add SwiftlyAside/review-ledger
claude plugin install review-ledger@review-ledger
```

Requires Node ≥ 20 and the `codex` CLI on PATH (≥ 0.153: `exec resume`, `--json`, `--output-schema`).

## 30-second use

```bash
PLUGIN=~/.claude/plugins/cache/review-ledger/review-ledger/<version>   # or wherever Claude Code installed it
node "$PLUGIN/scripts/review-ledger.mjs" init          # once per repo → .review/config.json + rubric.md
# edit .review/rubric.md: what is P0/P1 in THIS repo
node "$PLUGIN/scripts/review-ledger.mjs" open --focus "ticket-123"
node "$PLUGIN/scripts/review-ledger.mjs" reply F1 fix --evidence "node --test → 12 passed"
node "$PLUGIN/scripts/review-ledger.mjs" reply F2 reject --reason "src/x.js:31 already validates"
node "$PLUGIN/scripts/review-ledger.mjs" round
```

In Claude Code just say "run the review loop" — the `review-ledger` skill knows the path.

Use `help`, `-h` or `--help` to print usage without starting a review.

## How it converges

| status | meaning |
|---|---|
| `converged` | no unresolved P0/P1 and the last round was clean |
| `escalated` | all remaining blockers are disputed, the author escalated, or a resumed reviewer turn drifted |
| `capped` | `max_rounds` (3) reached → user decides |
| `stalled` | same open set, same HEAD, no transitions for two rounds → user decides |

In `converged`, `capped` and `escalated` runs, authors can still answer pending non-blocking findings (P2/P3 by default). These replies leave the run status unchanged and receive no further review. Capped and escalated runs still need a user decision.

The CLI pins the model, effort and sandbox on every call and checks each reply against the thread's new `turn_context`. Drift discards the reply. R1 opens no run, and a resumed run escalates. Missing data triggers an `UNVERIFIED` warning. The ledger records the selected effort in `history[].effort` and the verification result and observed settings in `history[].reviewer`.

Details: [docs/protocol.md](docs/protocol.md) · 한국어: [docs/protocol.ko.md](docs/protocol.ko.md)

## Configuration (`.review/config.json`)

| key | default | notes |
|---|---|---|
| `reviewer.model` / `effort_open` / `effort_round` / `effort_reopen` | `gpt-6.3-astra` / `high` / `high` / `high` | `effort_reopen` applies only to the round after a reopen. Maximum effort is `xhigh` |
| `reviewer.probe_model` | `gpt-5.6-terra` | used only by the 30-second sandbox probe |
| `base` | `origin/main` | diff is `git diff $(git merge-base base HEAD)` |
| `blocking` | `["P0","P1"]` | only these hold the loop |
| `max_rounds` / `clean_rounds_required` / `timeout_ms` | `3` / `1` / `1200000` | timeout per attempt. Only transient service failures trigger retries, up to three attempts per request plus backoff |
| `transport` | `sandbox` | `sandbox`: reviewer runs a `git diff` limited to the in-scope tracked files itself (read-only); untracked in-scope files are listed for full reads. `inline`: diff + file bodies are embedded and the reviewer is told to use no tools |
| `codex_sandbox` | `read-only` | resumes pin the saved sandbox with `sandbox_mode`. Use `danger-full-access` only if read-only exec is broken. It adds `approval_policy=never` on open and resume |
| `probe` | `true` | sandbox liveness check before `open` (sandbox transport only) |
| `inline_max_bytes` | `400000` | per-round diff and file budget. Only tracked bodies can be trimmed |
| `gate_tail_bytes` | `4000` | how much of each gate's output the reviewer sees |
| `exclude` | ledger, `ledger.md`, `runs/**` under `.review` | never reviewed. The committed `.review/config.json` and rubrics stay reviewable — a first-segment exclude like `.review` would hide them |
| `scopes` | `{}` | `{ "docs": { "include": ["docs/**"], "exclude": [] } }` → `open --scope docs` |
| `scopes.<name>.rubric` | — | optional extra rubric file appended after `.review/rubric.md` when that scope is selected |
| `gates` | `[]` | shell commands run before every round; exit code + output tail are sent to the reviewer as evidence |

## Hooks

- **Stop** blocks ending the turn while the ledger is `open` with unresolved blocking findings. Its hint lists all pending author replies. It passes when the run needs the user.
- **PostToolUse** (Edit/Write/MultiEdit): reminds you to reply when you edit a file an open finding points at.

Both are inert in repos that never ran `init`. Do not enable the codex companion plugin's own Stop review gate alongside this one — re-reviewing on every stop without a ledger is what causes infinite ping-pong.

## Development

```bash
npm test                          # unit + e2e with a fake codex (no tokens spent)
claude plugin validate --strict . # manifest check
```

MIT © 2026 Ilan Kim
