import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { globToRegExp, matchScope, resolveScope, changedFiles, mergeBase, collectInline, diffText, sandboxDiffCommand, sandboxTarget } from '../scripts/lib/payload.mjs'
import { mergeConfig } from '../scripts/lib/config.mjs'
import { makeRepo, write } from './helpers/tmp-repo.mjs'

test('globToRegExp: **, *, ?', () => {
  assert.ok(globToRegExp('src/**/*.js').test('src/a/b/c.js'))
  assert.ok(globToRegExp('src/**/*.js').test('src/c.js'))
  assert.ok(!globToRegExp('src/*.js').test('src/a/c.js'))
  assert.ok(globToRegExp('**').test('anything/at/all'))
  assert.ok(globToRegExp('a?.md').test('ab.md'))
  assert.ok(!globToRegExp('a.md').test('aXmd'))
})

test('resolveScope: default is everything minus config.exclude; named scope adds include/exclude; unknown throws', () => {
  const cfg = mergeConfig({ scopes: { docs: { include: ['docs/**'], exclude: ['docs/gen/**'] } } })
  assert.deepEqual(resolveScope(cfg, null), { include: ['**'], exclude: ['.review/ledger.json', '.review/ledger.md', '.review/runs/**'] })
  const s = resolveScope(cfg, 'docs')
  assert.ok(matchScope('docs/a.md', s)); assert.ok(!matchScope('docs/gen/x.md', s)); assert.ok(!matchScope('src/a.js', s))
  assert.throws(() => resolveScope(cfg, 'nope'), /unknown scope "nope"/)
})

test('changedFiles: tracked diffs + untracked, filtered by scope, sorted; collectInline modes', () => {
  const { root, run } = makeRepo()
  run(['checkout', '-q', '-b', 'feat'])
  write(root, 'src/a.js', 'const a = 1\n'); write(root, 'docs/x.md', 'x\n'); write(root, '.review/ledger.json', '{}')
  run(['add', 'src/a.js']); run(['commit', '-q', '-m', 'a'])
  write(root, 'src/a.js', 'const a = 2\n')
  const mb = mergeBase(root, 'main')
  const all = changedFiles(root, mb, { include: ['**'], exclude: ['.review'] })
  assert.deepEqual(all, ['docs/x.md', 'src/a.js'])
  assert.deepEqual(changedFiles(root, mb, { include: ['src/**'], exclude: [] }), ['src/a.js'])
  const full = collectInline({ root, from: mb, files: all, maxBytes: 100000 })
  assert.equal(full.mode, 'full'); assert.match(full.diff, /\+const a = 2/); assert.equal(full.files.length, 2)
  assert.equal(full.files.find((f) => f.path === 'docs/x.md').content, 'x\n')
  const diffOnly = collectInline({ root, from: mb, files: all, maxBytes: full.bytes - 1 })
  assert.equal(diffOnly.mode, 'diff-only')
  assert.equal(collectInline({ root, from: mb, files: all, maxBytes: 5 }).mode, 'over')
})

test('changedFiles: non-ASCII paths are returned unquoted (core.quotepath) for tracked, untracked and the inline diff', () => {
  const { root, run } = makeRepo()
  run(['checkout', '-q', '-b', 'feat'])
  write(root, 'lorebook/01-설정집.md', '본문\n'); run(['add', '-A']); run(['commit', '-q', '-m', 'k'])
  write(root, 'characters/02-캐릭터.md', '카드\n')
  const mb = mergeBase(root, 'main')
  const files = changedFiles(root, mb, { include: ['**'], exclude: [] })
  assert.deepEqual(files, ['characters/02-캐릭터.md', 'lorebook/01-설정집.md'])
  assert.deepEqual(changedFiles(root, mb, { include: ['lorebook/**'], exclude: [] }), ['lorebook/01-설정집.md'])
  const full = collectInline({ root, from: mb, files, maxBytes: 100000 })
  assert.equal(full.mode, 'full')
  assert.match(full.diff, /a\/lorebook\/01-설정집\.md/)
  assert.equal(full.files.find((f) => f.path === 'lorebook/01-설정집.md').content, '본문\n')
})

test('sandboxDiffCommand: diff limited to the given tracked files, shell-quoted; null when there is nothing tracked', () => {
  assert.equal(sandboxDiffCommand('origin/main', ['src/a.js', "we'ird/설정.md", 'pages/[id].tsx']), "git diff $(git merge-base origin/main HEAD) -- ':(top,literal)src/a.js' ':(top,literal)we'\\''ird/설정.md' ':(top,literal)pages/[id].tsx'")
  assert.equal(sandboxDiffCommand('origin/main', []), null)
})

test('sandboxTarget: scope include survives, untracked in-scope files are listed separately (git diff cannot show them)', () => {
  const { root, run } = makeRepo()
  run(['checkout', '-q', '-b', 'feat'])
  write(root, 'src/a.js', 'const a = 1\n'); run(['add', '-A']); run(['commit', '-q', '-m', 'a'])
  write(root, 'src/c.js', 'new\n'); write(root, 'docs/x.md', 'x\n')
  const mb = mergeBase(root, 'main')
  const files = changedFiles(root, mb, { include: ['src/**'], exclude: [] })
  assert.deepEqual(files, ['src/a.js', 'src/c.js'])
  const t = sandboxTarget(root, 'main', files)
  assert.deepEqual(t.tracked, ['src/a.js']); assert.deepEqual(t.untracked, ['src/c.js'])
  assert.equal(t.diffCommand, "git diff $(git merge-base main HEAD) -- ':(top,literal)src/a.js'")
  assert.ok(!t.diffCommand.includes('docs/x.md'))
  // literal pathspec: a bracketed filename must not act as a glob that matches its siblings
  write(root, 'pages/[id].tsx', 'id\n'); write(root, 'pages/i.tsx', 'i\n'); write(root, 'pages/d.tsx', 'd\n'); run(['add', 'pages']); run(['commit', '-q', '-m', 'pages'])
  const lit = sandboxTarget(root, 'main', ['pages/[id].tsx'])
  const shown = execFileSync('sh', ['-c', `${lit.diffCommand.replace('git diff ', 'git diff --name-only ')}`], { cwd: root, encoding: 'utf8' }).trim().split('\n')
  assert.deepEqual(shown, ['pages/[id].tsx'])
  const onlyNew = sandboxTarget(root, 'main', ['src/c.js'])
  assert.equal(onlyNew.diffCommand, null); assert.deepEqual(onlyNew.untracked, ['src/c.js'])
})

test('tracked non-UTF-8 changes stay readable in a delta without full file bodies', () => {
  const { root } = makeRepo()
  write(root, 'README.md', Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]))
  const delta = collectInline({ root, from: 'HEAD', files: ['README.md'], delta: true, maxBytes: 1000 })
  assert.match(delta.diff, /\+ÇÑ±Û/)
  assert.match(delta.diff, /\(non-UTF-8, shown as latin1\)/)
  assert.doesNotMatch(delta.diff, /�/)
  assert.deepEqual(delta.files, [])
})

test('only NULs within the first 8192 bytes mark files as binary', () => {
  const { root } = makeRepo()
  write(root, 'inside', 'a'.repeat(8191) + '\0')
  write(root, 'outside', 'a'.repeat(8192) + '\0')
  const { files } = collectInline({ root, from: 'HEAD', files: ['inside', 'outside'], maxBytes: 100000 })
  assert.deepEqual(files.map((f) => f.binary), [true, false])
})

test('inline diff treats bracketed paths literally', () => {
  const { root, run } = makeRepo()
  write(root, 'pages/[id].tsx', 'target\n')
  write(root, 'pages/i.tsx', 'sibling\n')
  run(['add', 'pages'])
  const diff = diffText(root, 'HEAD', ['pages/[id].tsx'])
  assert.match(diff, /\+target/)
  assert.doesNotMatch(diff, /sibling/)
})

test('inline diff and file discovery surface Git failures', () => {
  const { root } = makeRepo()
  assert.throws(() => diffText(root, 'missing-ref', ['README.md']), /missing-ref/)
  assert.throws(() => changedFiles(root, 'missing-ref', {}), /missing-ref/)
})
