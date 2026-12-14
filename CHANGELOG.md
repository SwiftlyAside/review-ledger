# Changelog

## 0.3.0

This release builds on 0.2.2 and keeps its reviewer checks on every attempt, including corrective requests.

- Authors can answer pending non-blocking findings after convergence. The Stop hook still gates only on blockers and lists all pending replies.
- Inline reviews include current untracked text and deletion markers every round. The CLI enforces the byte cap, uses literal Git paths and reports Git failures.
- A NUL in the first 8 KiB identifies a binary file. Inline requests replace tracked and untracked binary bodies with the byte count and first 12 SHA-256 hex digits. They label non-UTF-8 text and show it as latin1.
- Codex calls retry transient failures up to three total attempts with backoff and separate artifacts. The final JSONL `error` or `turn.failed` event determines whether to retry. Without one, the CLI checks filtered stderr. Status codes require HTTP context. Timeouts and schema failures never trigger a retry.
- Round failures now point to the events file for the failed attempt, including corrective requests. A thread mismatch fails immediately.
- Normal and salvaged responses must satisfy the review schema. Each round records its effort, and reopen effort applies only to the next round.
- New configurations and this repository use `gpt-6.3-astra` at `high` for open, round and reopen. The sandbox probe keeps `gpt-5.6-terra`. The maximum supported reviewer effort is `xhigh`.
- codex-cli 0.177.3 marks `-c` deprecated but has no dedicated effort flag, so the plugin keeps `-c model_reasoning_effort`. A live open → round smoke test verified `exec resume -m` on 0.177.3 on 2026-12-14.

## 0.2.2

- Resumes pin model, effort and sandbox, reject thread changes and clear stale replies. Older ledgers recover the sandbox from the first turn.
- The CLI checks each reply against the rollout and records observed settings. Drift discards the reply and escalates resumed runs. Missing data triggers an `UNVERIFIED` warning.
- Help exits before command dispatch. The repository rubric explains resume pinning.
