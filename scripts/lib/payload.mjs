import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

/** core.quotepath=off: without it git prints non-ASCII paths as "\354\204..." octal in quotes, which then match no glob and read no file. */
function gitBytes(root, args) {
  return execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
}
export function git(root, args, fallback) {
  try { return gitBytes(root, args).toString('utf8').trim() } catch (e) {
    if (fallback !== undefined) return fallback
    throw e
  }
}
export function globToRegExp(glob) {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' } else re += '.*' }
      else re += '[^/]*'
    } else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`)
}
/** An exclude glob also matches when it equals the first path segment, so `.review` drops `.review/x`. */
export function matchScope(path, scope) {
  const inc = (scope.include || ['**']).map(globToRegExp), exc = (scope.exclude || []).map(globToRegExp)
  const first = path.split('/')[0]
  return inc.some((r) => r.test(path)) && !exc.some((r) => r.test(path) || r.test(first))
}
export function resolveScope(config, name) {
  const base = { include: ['**'], exclude: [...(config.exclude || [])] }
  if (!name) return base
  const s = config.scopes?.[name]
  if (!s) throw new Error(`unknown scope "${name}" (known: ${Object.keys(config.scopes || {}).join(', ') || 'none'})`)
  return { include: [...s.include], exclude: [...base.exclude, ...(s.exclude || [])] }
}
export function mergeBase(root, base) { return git(root, ['merge-base', base, 'HEAD'], '') || null }
export function head(root) { return git(root, ['rev-parse', 'HEAD']) }
export function untrackedFiles(root) { return new Set(git(root, ['ls-files', '--others', '--exclude-standard']).split(/\r?\n/).filter(Boolean)) }
export function changedFiles(root, from, scope) {
  const tracked = git(root, ['diff', '--name-only', from]).split(/\r?\n/)
  return [...new Set([...tracked, ...untrackedFiles(root)])].filter(Boolean).filter((p) => matchScope(p, scope)).sort()
}
const latin1Note = '(non-UTF-8, shown as latin1)'
export function diffText(root, from, files) {
  if (!files.length) return ''
  const buf = gitBytes(root, ['diff', from, '--', ...files.map((p) => `:(literal)${p}`)])
  if (isUtf8(buf)) return buf.toString('utf8').trim()
  // A diff can mix encodings. Keep UTF-8 paths and surrounding lines intact.
  const lines = [latin1Note]
  for (let start = 0; start < buf.length;) {
    const end = buf.indexOf(10, start)
    const line = buf.subarray(start, end < 0 ? buf.length : end)
    lines.push(line.toString(isUtf8(line) ? 'utf8' : 'latin1'))
    start += line.length + 1
  }
  return lines.join('\n').trimEnd()
}
export function readEntry(root, p, { skipText = false } = {}) {
  const abs = join(root, p)
  if (!existsSync(abs)) return { path: p, deleted: true }
  if (statSync(abs).isDirectory()) return null
  const buf = readFileSync(abs)
  if (buf.subarray(0, 8192).includes(0)) {
    return { path: p, binary: true, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex').slice(0, 12) }
  }
  if (skipText) return null
  if (!isUtf8(buf)) return { path: p, content: buf.toString('latin1'), binary: false, latin1: true }
  return { path: p, content: buf.toString('utf8'), binary: false }
}
export function fileBlock(f) {
  const lines = [`## File: ${f.path}`]
  if (f.deleted) lines.push('(deleted)')
  else if (f.binary) lines.push(`(binary — omitted, ${f.bytes} B, sha256 ${f.sha256})`)
  else {
    if (f.latin1) lines.push(latin1Note)
    lines.push('```', f.content, '```')
  }
  return [...lines, '']
}
export function collectInline({ root, from, files, maxBytes, delta = false }) {
  const untracked = untrackedFiles(root)
  const contents = [], tracked = []
  for (const p of files) {
    const entry = readEntry(root, p, { skipText: delta && !untracked.has(p) })
    // Exclude binary bodies even if Git attributes force a text diff.
    if (!untracked.has(p) && !entry?.binary) tracked.push(p)
    if (entry) contents.push(entry)
  }
  const diff = diffText(root, from, tracked)
  const size = (entries) => entries.reduce((n, f) => n + Buffer.byteLength(fileBlock(f).join('\n')) + 1, Buffer.byteLength(diff))
  const fullBytes = size(contents)
  if (fullBytes <= maxBytes) return { diff, files: contents, mode: 'full', bytes: fullBytes }
  const required = contents.filter((f) => f.deleted || f.binary || untracked.has(f.path))
  const bytes = size(required)
  return { diff, files: required, mode: bytes <= maxBytes ? 'diff-only' : 'over', bytes }
}
/** Literal, root-anchored pathspec in single quotes: `[id]`, `*`, `?` and a leading `:` in a filename must not become git pathspec syntax. */
const pathspec = (x) => `':(top,literal)${String(x).replace(/'/g, `'\\''`)}'`
/** Diff limited to the in-scope tracked files (so `--scope` survives the sandbox transport); null when nothing tracked changed. */
export function sandboxDiffCommand(base, tracked) {
  return tracked.length ? `git diff $(git merge-base ${base} HEAD) -- ${tracked.map(pathspec).join(' ')}` : null
}
/** Sandbox target for one round: tracked files go into the diff command, untracked ones are listed for full reads (git diff cannot show them). */
export function sandboxTarget(root, base, files) {
  const u = untrackedFiles(root)
  const tracked = files.filter((f) => !u.has(f)), untracked = files.filter((f) => u.has(f))
  return { diffCommand: sandboxDiffCommand(base, tracked), tracked, untracked }
}
