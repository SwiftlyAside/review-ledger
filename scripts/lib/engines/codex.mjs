import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

// REVIEW_LEDGER_CODEX_BIN overrides the executable; REVIEW_LEDGER_CODEX_PREFIX is prepended to the args (tests: node fake-codex.mjs …).
export function codexBin() { return process.env.REVIEW_LEDGER_CODEX_BIN || 'codex' }
export function codexPrefix() { const p = process.env.REVIEW_LEDGER_CODEX_PREFIX; return p ? [p] : [] }

export function openArgs({ model, effort, sandbox, root, schema, outFile }) {
  const extra = sandbox === 'danger-full-access' ? ['-c', 'approval_policy="never"'] : []
  return ['exec', '-m', model, '-c', `model_reasoning_effort="${effort}"`, '-s', sandbox, ...extra, '-C', root, '--skip-git-repo-check', '--json', '--output-schema', schema, '-o', outFile, '-']
}
/** Resume pins the saved model and inherits the thread sandbox. */
export function resumeArgs({ threadId, model, effort, schema, outFile }) {
  return ['exec', 'resume', threadId, '-m', model, '-c', `model_reasoning_effort="${effort}"`, '--json', '--output-schema', schema, '-o', outFile, '-']
}
export function parseThreadId(stdout) {
  for (const line of (stdout || '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue
    try { const ev = JSON.parse(line); if (ev.type === 'thread.started' && ev.thread_id) return ev.thread_id } catch { /* skip */ }
  }
  return null
}
const tailStderr = (s) => (s || '').split('\n')
  .filter((x) => x.trim() && !/ERROR rmcp|failed to load skill/.test(x) && !/\breconnecting\b/i.test(x))
  .slice(-5).join(' | ')

/** True when the --json stream carries a finished turn (codex has answered even if the process never exited). */
export function turnCompleted(stdout) {
  for (const line of (stdout || '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue
    try { if (JSON.parse(line).type === 'turn.completed') return true } catch { /* skip */ }
  }
  return false
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
function withRetries(call, sleep = sleepSync) {
  for (let attempt = 1; ; attempt++) {
    const result = call()
    if (!result.transient || attempt === 3) return result
    const base = 5000 * 2 ** (attempt - 1)
    sleep(base + Math.floor(Math.random() * base))
  }
}

// Earlier errors may have recovered. Review text can itself mention an outage.
function lastFailure(stdout) {
  for (const line of (stdout || '').split(/\r?\n/).reverse()) {
    if (!line.trimStart().startsWith('{')) continue
    try {
      const ev = JSON.parse(line)
      if (ev.type === 'error' || ev.type === 'turn.failed') return line
    } catch { /* skip non-JSON */ }
  }
}

function failure(res, message) {
  const detail = lastFailure(res.stdout) || tailStderr(res.stderr)
  const transient = /overload|capacity|rate[ _-]?limit/i.test(detail)
    || /\b(?:status(?: code)?|HTTP(?:\/[\d.]+)?)\b["\s:=]+(?:429|5\d\d|5xx)\b/i.test(detail)
    || /\b(?:5\d\d (?:Service|Bad Gateway|Gateway Timeout)|429 Too Many Requests)\b/i.test(detail)
  return { ok: false, transient, error: detail ? `${message}: ${detail}` : message }
}

export function runCodex(args, options) {
  // Corrections and manual reruns can also encounter artifacts left by an earlier call.
  let attempt = 0
  return withRetries(() => {
    let outFile, eventsFile
    do {
      const suffix = ++attempt === 1 ? '' : `.a${attempt}`
      outFile = options.outFile && options.outFile + suffix
      eventsFile = options.eventsFile && options.eventsFile + suffix
    } while ((outFile && existsSync(outFile)) || (eventsFile && existsSync(eventsFile)))
    const argv = [...args]
    const index = argv.lastIndexOf('-o')
    if (index >= 0) argv[index + 1] = outFile
    const result = runAttempt(argv, { ...options, outFile, eventsFile })
    return { ...result, eventsFile }
  }, options.sleep)
}

function runAttempt(args, { cwd, input, outFile, eventsFile, timeout, validate, expectedThreadId, spawnSync = nodeSpawnSync }) {
  const res = spawnSync(codexBin(), [...codexPrefix(), ...args], { cwd, input, encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024 })
  if (eventsFile) writeFileSync(eventsFile, res.stdout || '')
  const threadId = parseThreadId(res.stdout)
  if (expectedThreadId && threadId && threadId !== expectedThreadId) return { ok: false, threadId, error: `thread mismatch: expected ${expectedThreadId}, got ${threadId}` }
  // A timed-out process that already emitted turn.completed and a valid output file has answered — the hang is at exit,
  // not in the review (observed 2026-09-10: 20-minute wait after a 271-token reply). Salvage instead of re-running the round.
  const salvage = res.error?.code === 'ETIMEDOUT' && turnCompleted(res.stdout)
  if (res.error && !salvage) return { ok: false, threadId, error: res.error.code === 'ETIMEDOUT' ? `timeout after ${timeout} ms` : String(res.error.message || res.error) }
  if (!salvage && res.status !== 0) return { threadId, ...failure(res, `codex exit ${res.status}`) }
  if (!outFile || !existsSync(outFile)) {
    if (salvage) return { ok: false, threadId, error: `timeout after ${timeout} ms: no output file` }
    return { threadId, ...failure(res, 'no output file') }
  }
  let parsed
  try { parsed = JSON.parse(readFileSync(outFile, 'utf8')) } catch (e) { return { ok: false, threadId, error: `output is not JSON: ${e.message}` } }
  const v = validate ? validate(parsed) : null
  if (v) return { ok: false, threadId, error: `schema: ${v}` }
  return { ok: true, threadId, output: parsed, salvaged: salvage || undefined }
}

/** 30-second liveness check of the read-only sandbox: can the reviewer run a shell command at all? */
export function probe(options) {
  return withRetries(() => probeAttempt(options), options.sleep)
}

function probeAttempt({ model, root, timeout = 30000, spawnSync = nodeSpawnSync }) {
  const args = ['exec', '-m', model, '-c', 'model_reasoning_effort="low"', '-s', 'read-only', '-C', root, '--skip-git-repo-check', '-']
  const res = spawnSync(codexBin(), [...codexPrefix(), ...args], { cwd: root, input: 'Run exactly this shell command and reply with its output only: git log --oneline -1', encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024 })
  if (res.error) return { ok: false, error: res.error.code === 'ETIMEDOUT' ? 'probe timeout' : String(res.error.message || res.error) }
  const out = `${res.stdout || ''}\n${res.stderr || ''}`
  if (/deny-read ACLs|helper_unknown_error/.test(out)) return { ok: false, error: 'sandbox exec is broken on this machine (deny-read ACLs)' }
  if (res.status !== 0) return failure(res, `probe exit ${res.status}`)
  return { ok: true }
}
