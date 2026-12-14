import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateReply } from '../scripts/lib/ledger.mjs'
import { openArgs, resumeArgs, parseThreadId, runCodex, probe } from '../scripts/lib/engines/codex.mjs'

test('openArgs pins model/effort/sandbox; danger-full-access adds approval_policy=never', () => {
  const a = openArgs({ model: 'm', effort: 'xhigh', sandbox: 'read-only', root: '/r', schema: '/s.json', outFile: '/o.json' })
  assert.deepEqual(a, ['exec', '-m', 'm', '-c', 'model_reasoning_effort="xhigh"', '-s', 'read-only', '-C', '/r', '--skip-git-repo-check', '--json', '--output-schema', '/s.json', '-o', '/o.json', '-'])
  const d = openArgs({ model: 'm', effort: 'xhigh', sandbox: 'danger-full-access', root: '/r', schema: '/s.json', outFile: '/o.json' })
  assert.ok(d.includes('approval_policy="never"'))
})
test('resumeArgs pins the model and inherits the sandbox', () => {
  const a = resumeArgs({ threadId: 't1', model: 'saved', effort: 'medium', schema: '/s.json', outFile: '/o.json' })
  assert.deepEqual(a, ['exec', 'resume', 't1', '-m', 'saved', '-c', 'model_reasoning_effort="medium"', '--json', '--output-schema', '/s.json', '-o', '/o.json', '-'])
})
test('parseThreadId reads thread.started', () => {
  assert.equal(parseThreadId('junk\n{"type":"thread.started","thread_id":"abc"}\n{"type":"x"}'), 'abc')
  assert.equal(parseThreadId(''), null)
})
test('runCodex: success, non-zero exit, missing output, bad JSON, schema failure, timeout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-cx-')); let out = join(dir, 'o.json'); const ev = join(dir, 'e.jsonl')
  const mk = (r, side) => () => { side?.(); return { stdout: '{"type":"thread.started","thread_id":"T"}\n', stderr: '', status: 0, ...r } }
  const good = { verdict: 'approve', summary: '', findings: [], replies: [] }
  let r = runCodex(['x'], { cwd: dir, input: 'q', outFile: out, eventsFile: ev, timeout: 5, validate: () => null, spawnSync: mk({}, () => writeFileSync(out, JSON.stringify(good))) })
  assert.equal(r.ok, true); assert.equal(r.threadId, 'T'); assert.deepEqual(r.output, good)
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: out, timeout: 5, spawnSync: mk({ status: 2, stderr: 'boom\nERROR rmcp noise' }) })
  assert.match(r.error, /codex exit 2: boom/); assert.ok(!r.error.includes('rmcp'))
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: join(dir, 'none.json'), timeout: 5, spawnSync: mk({}) })
  assert.match(r.error, /no output file/)
  out = join(dir, 'bad.json')
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: out, timeout: 5, spawnSync: mk({}, () => writeFileSync(out, '{nope')) })
  assert.match(r.error, /not JSON/)
  out = join(dir, 'schema.json')
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: out, timeout: 5, validate: () => 'verdict', spawnSync: mk({}, () => writeFileSync(out, JSON.stringify(good))) })
  assert.match(r.error, /schema: verdict/)
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: out, timeout: 5, spawnSync: () => ({ error: { code: 'ETIMEDOUT' }, stdout: '' }) })
  assert.match(r.error, /timeout after 5 ms/)
  // timeout AFTER the turn completed with a valid output file = the process hung at exit; the reply is salvaged
  out = join(dir, 'salvage.json')
  const done = '{"type":"thread.started","thread_id":"t9"}\n{"type":"turn.completed","usage":{}}\n'
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: out, timeout: 5, validate: () => null, spawnSync: () => { writeFileSync(out, JSON.stringify(good)); return { error: { code: 'ETIMEDOUT' }, stdout: done } } })
  assert.equal(r.ok, true); assert.equal(r.salvaged, true); assert.equal(r.threadId, 't9')
  // turn.completed but the output file is missing or invalid: still a failure
  r = runCodex(['x'], { cwd: dir, input: 'q', outFile: join(dir, 'none.json'), timeout: 5, spawnSync: () => ({ error: { code: 'ETIMEDOUT' }, stdout: done }) })
  assert.equal(r.ok, false); assert.match(r.error, /no output file/)
})
test('probe detects ACL breakage and timeouts', () => {
  assert.equal(probe({ model: 'm', root: '/r', spawnSync: () => ({ status: 0, stdout: 'abc123 init', stderr: '' }) }).ok, true)
  assert.match(probe({ model: 'm', root: '/r', spawnSync: () => ({ status: 0, stdout: '', stderr: 'apply deny-read ACLs' }) }).error, /deny-read/)
  assert.match(probe({ model: 'm', root: '/r', spawnSync: () => ({ error: { code: 'ETIMEDOUT' } }) }).error, /timeout/)
})

test('probe retries transient failures with exponential backoff and jitter', () => {
  const delays = []
  let calls = 0
  const res = probe({ root: '/r', model: 'm', sleep: (ms) => delays.push(ms), spawnSync: () => {
    calls++
    if (calls === 1) return { status: 1, stderr: 'overloaded' }
    if (calls === 2) return { status: 1, stderr: 'rate_limit_exceeded' }
    return { status: 0 }
  } })
  assert.equal(res.ok, true)
  assert.equal(delays.length, 2)
  assert.ok(delays[0] >= 5000 && delays[0] < 10000)
  assert.ok(delays[1] >= 10000 && delays[1] < 20000)
})

test('Codex retries JSONL errors and stops after three attempts', () => {
  for (const event of [{ type: 'error', message: 'at capacity' }, { type: 'turn.failed', error: { message: 'HTTP 503' } }]) {
    let calls = 0
    const r = runCodex(['exec'], { sleep: () => {}, spawnSync: () => {
      calls++
      return { status: 1, stdout: JSON.stringify(event) }
    } })
    assert.equal(r.ok, false)
    assert.equal(calls, 3)
  }
})

function failedReview(stderr, events = []) {
  let calls = 0
  const result = runCodex(['exec'], { sleep: () => {}, spawnSync: () => {
    calls++
    return { status: 1, stderr, stdout: events.map((ev) => JSON.stringify(ev)).join('\n') }
  } })
  assert.equal(result.ok, false)
  return { calls, error: result.error }
}

test('a final context overflow overrides reconnect notices and earlier JSONL failures', () => {
  const { calls, error } = failedReview('HTTP 503, reconnecting', [
    { type: 'error', message: '503 Service Unavailable' },
    { type: 'turn.failed', error: { message: 'context window exceeded by 503 tokens' } },
  ])
  assert.equal(calls, 1)
  assert.match(error, /context window exceeded/)
})

test('stderr fallback ignores filtered noise, reconnects and bare numbers', () => {
  for (const stderr of [
    'ERROR rmcp HTTP 503\nfailed to load skill: capacity\ninvalid model',
    '503 Service Unavailable, reconnecting\ncontext window exceeded',
    'invalid argument at line 502, column 429',
    'HTTP 503\n1\n2\n3\n4\ninvalid model',
  ]) assert.equal(failedReview(stderr).calls, 1, stderr)
})

test('only HTTP status codes and final service errors trigger status-based retries', () => {
  for (const stderr of ['status 500', 'HTTP 502', '502 Bad Gateway', '504 Gateway Timeout', 'HTTP 429', '503 Service Unavailable']) {
    assert.equal(failedReview(stderr).calls, 3, stderr)
  }
  const { calls, error } = failedReview('warning', [
    { type: 'turn.failed', error: { message: 'invalid model' } },
    { type: 'error', message: '503 Service Unavailable' },
  ])
  assert.equal(calls, 3)
  assert.match(error, /503 Service Unavailable/)
})

test('retry isolates output and events and cannot accept stale JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rl-retry-'))
  const outFile = join(dir, 'reply.json'), eventsFile = join(dir, 'events.jsonl')
  const paths = []
  const r = runCodex(['exec', '-o', outFile], { outFile, eventsFile, sleep: () => {}, spawnSync: (_, args) => {
    const path = args[args.indexOf('-o') + 1]
    paths.push(path)
    if (paths.length === 1) {
      writeFileSync(path, JSON.stringify({ verdict: 'approve', summary: '', findings: [], replies: [] }))
      return { status: 1, stderr: 'rate limit exceeded', stdout: 'first' }
    }
    return { status: 0, stdout: 'second' }
  } })
  assert.equal(new Set(paths).size, 2)
  assert.match(r.error, /no output file/)
  assert.equal(JSON.parse(readFileSync(outFile)).verdict, 'approve')
  assert.equal(readFileSync(eventsFile, 'utf8'), 'first')
  assert.equal(readFileSync(eventsFile + '.a2', 'utf8'), 'second')
})

test('timeouts make one Codex call even if a completed turn is missing its output', () => {
  for (const stdout of ['', '{"type":"turn.completed"}']) {
    let calls = 0
    const outFile = join(mkdtempSync(join(tmpdir(), 'rl-timeout-')), 'reply.json')
    const r = runCodex(['exec', '-o', outFile], { outFile, timeout: 5, sleep: () => {}, spawnSync: () => {
      calls++
      return { error: { code: 'ETIMEDOUT' }, stdout, stderr: 'HTTP 503' }
    } })
    assert.equal(calls, 1, stdout || 'incomplete turn')
    assert.equal(r.ok, false)
    assert.match(r.error, stdout ? /no output file/ : /timeout after 5 ms/)
  }
})

for (const salvage of [false, true]) test((salvage ? 'salvaged' : 'normal') + ' reply needs a summary', () => {
  const outFile = join(mkdtempSync(join(tmpdir(), 'rl-schema-')), 'reply.json')
  const r = runCodex(['exec'], { outFile, validate: validateReply, spawnSync: () => {
    writeFileSync(outFile, JSON.stringify({ verdict: 'approve', findings: [], replies: [] }))
    return salvage ? { error: { code: 'ETIMEDOUT' }, stdout: '{"type":"turn.completed"}' } : { status: 0 }
  } })
  assert.equal(r.ok, false)
  assert.match(r.error, /summary/)
})

test('only error events trigger retries when output is missing', () => {
  for (const [type, expected] of [['item.completed', 1], ['error', 3]]) {
    let calls = 0
    const r = runCodex(['exec'], { sleep: () => {}, spawnSync: () => {
      calls++
      return { status: 0, stdout: JSON.stringify({ type, message: 'overloaded' }) }
    } })
    assert.equal(r.ok, false)
    assert.equal(calls, expected)
  }
})
