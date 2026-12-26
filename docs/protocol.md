# review-ledger protocol

Korean: [protocol.ko.md](./protocol.ko.md)

## 1. Problem

One-way review (diff → findings → fixes → fresh review) was measured at 10–20 rounds. Four causes:

1. Findings have no id, so a fixed or rejected item comes back next round in different words.
2. The author has no channel to say "rejected, because…", so intentional design gets re-flagged.
3. The only exit is `approve`, so a single P3 keeps the reviewer from saying yes.
4. The reviewer thread is reopened every round and forgets its earlier judgments.

The ledger closes all four: ids, mandatory author replies, blocking-severity gate with a round cap, and one reviewer thread resumed every round.

## 2. Components

| Path | Role | git |
|---|---|---|
| `templates/rubric.core.md` (plugin) | Severity definitions, reply verdicts, output contract. Sent verbatim first every round | plugin |
| `.review/rubric.md` | Repository section: invariants (a breach is P0/P1), out-of-scope artifacts, domain notes. Sent after the core every round | committed |
| `.review/config.json` | Reviewer model/effort, base, blocking severities, round cap, transport, scopes, gates | committed |
| `.review/ledger.json` · `.review/ledger.md` | The ledger (machine · human). Written only by the CLI. `open` creates it | **gitignored** |
| `.review/runs/<run_id>/r<n>.{request.md,reply.json,events.jsonl}` | Per-round audit trail | **gitignored** |
| `scripts/review-ledger.mjs` | `init` · `open` · `reply` · `round` · `status` · `escalate` · `close` | plugin |
| `hooks/hooks.json` | Stop gate + PostToolUse reminder | plugin |

## 3. Round flow

```
RL open [--scope <name>] [--focus "…"] [--transport inline] [--base <ref>]
   → probe (sandbox transport) → gates → R1 request → reviewer, new thread
   → findings deduplicated, ids F1… assigned, thread id stored. Compute status, which can already be converged
RL reply F1 fix     --evidence "node --test → 12 passed" [--commit 9be1d0c]
RL reply F3 reject  --reason "src/x.js:31 already validates"
RL reply F4 dispute --reason "idempotency key at src/y.js:44"
RL reply F6 defer   --reason "P3, ticket-123"          # P2/P3 only
RL round [--effort medium]
   → requires an open run and a reply to every open finding
   → gates → Rn request (replies, frozen, verified, disputed, changes) → same thread resumed
   → reviewer answers EVERY reply id with accept_fix | fix_insufficient | accept_rejection | maintain | withdraw | reopen
     and reports only new findings (different anchor)
   → ledger updated, status computed
RL status | escalate [--note] | close [--note]
```

## 4. States and convergence

Finding status: `open → fixed_claimed (author fix) → fixed_verified (accept_fix) | rejected_by_author → rejected_accepted (accept_rejection) | disputed (maintain ×2) | withdrawn | deferred | closed_by_user`.

```
converged ⇔ no blocking finding is open/fixed_claimed/rejected_by_author/disputed
            ∧ clean_streak ≥ clean_rounds_required   (clean = no new blocking, no fix_insufficient, no maintain, no reopen)
escalated ⇔ all remaining blockers are disputed, explicit escalation, or drift on resume → user decides
capped    ⇔ round ≥ max_rounds and not converged                  → user decides
stalled   ⇔ same open set, same HEAD, zero transitions, no new blocking, two rounds in a row → user decides
```

- Only `blocking` severities (default P0, P1) hold the loop. In `converged`, `capped` and `escalated` runs, `reply` still records one author action per unanswered non-blocking finding (P2/P3 by default). The run keeps its status and refuses `round`. These actions receive no further reviewer verdict. Capped and escalated runs still need a user decision.
- `maintain` twice on the same id freezes it as `disputed`; a third argument is not opened.
- `reopen` is accepted only on frozen or verified items and only with more than 20 characters of new evidence; anything else is discarded.
- A failed request leaves the round uncounted. The probe, initial review, resumed reviews and corrective requests each get up to three attempts. The CLI checks the last JSONL `error` or `turn.failed` event, falling back to the last five nonempty stderr lines after filtering out rmcp errors, skill load failures and reconnect notices. Only overload, capacity, rate-limit or HTTP 5xx failures trigger retries. Status codes require HTTP context. Round failures identify the events file for the failed attempt. Delays start at 5 and 10 seconds respectively, each with random jitter of less than the base delay. Each attempt gets fresh reply and event paths (`.a2`, `.a3`, …) and keeps earlier artifacts. The CLI clears the selected reply path before launching Codex.
- The cumulative execution budget per reviewer request is attempts × `timeout_ms`, up to 60 minutes by default, plus backoff. A corrective request has its own budget, so a round with a correction can take up to 120 minutes plus backoff and gate time. The separate sandbox probe allows up to three 30-second attempts plus backoff.
- Timeouts and schema errors alone do not trigger retries. A timeout is salvaged only when the stream contains `turn.completed` and that attempt's output passes the same schema checks as a normal reply.
- An unanswered reply id is a protocol violation: the ledger is left untouched, the request is re-sent once with the violation named; if still unanswered the round is not counted.
- `close --note` records the user's decision; every unresolved finding becomes `closed_by_user`.

Defaults: `blocking=[P0,P1]`, `max_rounds=3`, `clean_rounds_required=1`, `timeout_ms=1200000`.

## 5. Reviewer invocation

R1 (new thread; model, effort and sandbox pinned):

```sh
codex exec -m gpt-6.3-astra -c 'model_reasoning_effort="high"' -s read-only -C "$REPO" --skip-git-repo-check \
  --json --output-schema templates/review.schema.json -o .review/runs/<run>/r1.reply.json - < .review/runs/<run>/r1.request.md
```

R2+ resumes the same thread. Without explicit settings, `resume` falls back to the machine's model and sandbox defaults. The CLI passes the saved model with `-m` and the saved sandbox with `sandbox_mode` because `resume` does not accept `-s`.

```sh
codex exec resume "$THREAD" -m "$SAVED_MODEL" -c 'model_reasoning_effort="high"' -c 'sandbox_mode="read-only"' \
  --json --output-schema templates/review.schema.json -o .review/runs/<run>/r2.reply.json - < .review/runs/<run>/r2.request.md
```

R1 saves the thread ID from `thread.started`. A resumed reply with a missing or different ID fails immediately without a retry. With `codex_sandbox: "danger-full-access"`, the CLI adds `-c 'approval_policy="never"'` on open and every resume.

R1 uses `effort_open`. Later rounds use `effort_round`, except for the one round immediately after a `reopen`, which uses `effort_reopen`. All three default to `high`. An `--effort` override applies only to the current round. The maximum is `xhigh`. The CLI refuses `max` and records the effort it sent in `history[].effort`.

Before applying any reply, including a retry or correction, the CLI reads the thread's rollout at `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl` (`CODEX_HOME` defaults to `~/.codex`). It counts `turn_context` entries before and after each attempt and compares the new entry's model, effort and sandbox with the pinned settings. Concurrent resumes of the same thread are unsupported.

- Drift discards the reply and leaves the round uncounted. R1 opens no run. On resume, the drifted turn stays in the thread, so the run becomes `escalated`. Close it and open a new run.
- The CLI records observed settings in `history[].reviewer`. If the rollout, a new `turn_context` or any required field is missing, it warns `UNVERIFIED`, records `verified: false` and proceeds.
- For ledgers opened by 0.2.1 or earlier, the CLI recovers and saves `reviewer.sandbox` from the first `turn_context` in the oldest rollout. If recovery fails, it refuses the round without substituting the current configuration.
- Schema failures never trigger automatic retries. If you manually rerun `round`, a malformed reply from a completed turn can still be in the thread's context.

## 6. Transports

- **sandbox** (default): the request tells the reviewer to run `git diff $(git merge-base <base> HEAD) -- <in-scope tracked files>` (each file as a literal `:(top,literal)` pathspec, so `[id]`-style names are not globs) itself in a read-only sandbox, lists the untracked in-scope files for full reads (plain `git diff` cannot show them), and lets it read any other file for context only. The file set is recomputed every round, so `--scope` and files added after `open` survive the sandbox transport. Before R1 a 30-second probe (`reviewer.probe_model` at low effort, one shell command) checks that sandbox exec works; if it reports `deny-read ACLs` the run aborts and suggests `--transport inline`.
- **inline** forbids tool calls and embeds a literal-path Git diff against the merge base for R1 or the previous round's HEAD for R2+. Every round includes in-scope untracked text and marks deleted paths, including previously untracked files. A NUL in the first 8 KiB marks a binary file. The request gives its byte count and first 12 SHA-256 hex digits in place of the body, whether tracked or untracked. Non-UTF-8 text is labeled and shown as latin1. R1 also includes tracked text bodies when they fit. If the diff and required file blocks exceed `inline_max_bytes`, the CLI aborts before review. Narrow the scope or increase the cap. Git errors abort the request.

## 7. Scopes and gates

- `scopes`: named `{ include, exclude }` glob sets; `open --scope <name>` restricts the reviewed files. Without a scope every file changed against the base is reviewed, minus `exclude`. The shipped default `exclude` is exactly `.review/ledger.json`, `.review/ledger.md`, `.review/runs/**` — the committed `.review/config.json` and rubric files are review targets. An exclude glob also matches when it equals the first path segment, so a bare `.review` would hide them.
- `scopes.<name>.rubric` — optional extra rubric file sent after `rubric.md` when this scope is selected (repo-root-relative path; the run remembers it, so every later round sends it too).
- `gates`: shell commands the CLI runs right before R1 and every round (tests, linters, budget checks). Their exit codes and output tails are appended to the request as `## Deterministic gates` so the reviewer sees machine evidence, not the author's word. A failing gate does not stop the round.

## 8. Author rules

- Close the **class**, not the instance. The reviewer gives one surface example; find the sibling paths first and mention them in the reply.
- A fix reply cites the command you ran and its result. "Fixed" is not evidence.
- A rejection or dispute cites `file:line`. A rejection the reviewer cannot trace earns a `maintain`.
- The reviewer never edits files. Implementation delegated elsewhere is re-reviewed as the author's work.
- Never tell the reviewer which engine authored the change.

## 9. Hooks

- **Stop**: if the ledger is `open` and a blocking finding is unresolved, the turn cannot end; the hint lists every finding awaiting the author before suggesting `round`. `capped` / `escalated` / `stalled` print a note to stderr and pass. `stop_hook_active`, a missing ledger, or any parse error passes silently.
- **PostToolUse (Edit | Write | MultiEdit)**: editing a file that an open, fixed_claimed or rejected_by_author finding points at injects a reminder to reply before the next round. It never changes the ledger.
- Both read only `<repo>/.review/ledger.json`, so the plugin is inert in repositories that never ran `init`.
- Do not enable another Stop-time re-review gate (for example the Codex companion plugin's) alongside this one: re-reviewing on every stop without a ledger is exactly what causes infinite ping-pong.
