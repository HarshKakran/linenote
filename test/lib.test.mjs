import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseDiff, rowsOf, linesBetween, locationOf, feedbackPrompt,
  prReviewPayload, prReviewBodyOnly, parseArgs, parseHunkRanges, mapLine, remapLines,
  changedPaths, parseLsTree, pickDefaultBranch, isSafeRelPath, shellQuote, remoteCommand,
  MAX_LINES_PER_FILE,
} from '../plugins/linenote/hooks/lib.js'

const DIFF = `diff --git a/src/a.js b/src/a.js
index 1111111..2222222 100644
--- a/src/a.js
+++ b/src/a.js
@@ -1,3 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
+const c = 4
 export { a }
diff --git a/new.txt b/new.txt
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/new.txt
@@ -0,0 +1 @@
+hello
`

test('parseDiff reads files, status and counts', () => {
  const files = parseDiff(DIFF)
  assert.equal(files.length, 2)
  assert.equal(files[0].path, 'src/a.js')
  assert.equal(files[0].add, 2)
  assert.equal(files[0].del, 1)
  assert.equal(files[1].path, 'new.txt')
  assert.equal(files[1].status, 'added')
})

test('line numbers on each side', () => {
  const [f] = parseDiff(DIFF)
  const lines = f.hunks[0].lines
  assert.deepEqual(lines.map((l) => [l.kind, l.old, l.new]), [
    [' ', 1, 1], ['-', 2, null], ['+', null, 2], ['+', null, 3], [' ', 3, 4],
  ])
})

test('rowsOf and linesBetween select a range in either order', () => {
  const [f] = parseDiff(DIFF)
  assert.ok(rowsOf(f).some((r) => r.type === 'hunk'))
  const sel = linesBetween(f, 3, 1)
  assert.equal(sel.length, 3)
  assert.equal(locationOf(f.path, sel), 'src/a.js:2-3')
})

test('feedbackPrompt covers diff and reply comments', () => {
  const [f] = parseDiff(DIFF)
  const lines = linesBetween(f, 2, 2)
  const text = feedbackPrompt([
    { location: 'src/a.js:2', snippet: '+const b = 3', lines, body: 'why 3?' },
    { kind: 'reply', snippet: 'I used a cache\nfor speed', body: 'which cache?' },
  ])
  assert.match(text, /1\. src\/a\.js:2\n```diff\n\+const b = 3\n```\nComment: why 3\?/)
  assert.match(text, /2\. On this part of your earlier reply:\n> I used a cache\n> for speed\nComment: which cache\?/)
})

test('prReviewPayload puts comments on the right side and range', () => {
  const [f] = parseDiff(DIFF)
  const added = linesBetween(f, 2, 3)
  const removed = linesBetween(f, 1, 1)
  const p = prReviewPayload([
    { path: f.path, lines: added, body: 'x' },
    { path: f.path, lines: removed, body: 'y' },
  ], 'abc')
  assert.equal(p.commit_id, 'abc')
  assert.deepEqual(p.comments[0], { path: 'src/a.js', line: 3, side: 'RIGHT', body: 'x', start_line: 2, start_side: 'RIGHT' })
  assert.deepEqual(p.comments[1], { path: 'src/a.js', line: 2, side: 'LEFT', body: 'y' })
  const b = prReviewBodyOnly([{ location: 'src/a.js:2', snippet: '-const b = 2', body: 'y' }])
  assert.match(b.body, /\*\*src\/a\.js:2\*\*/)
})

test('mapLine follows lines across insertions, deletions and changes', () => {
  // old 1-10; insert 2 lines after 2; change line 5; delete lines 8-9
  const ranges = parseHunkRanges([
    '@@ -2,0 +3,2 @@', '+a', '+b',
    '@@ -5 +7 @@', '-x', '+y',
    '@@ -8,2 +9,0 @@', '-p', '-q',
  ].join('\n'))
  assert.deepEqual(ranges, [
    { oldStart: 2, oldCount: 0, newCount: 2 },
    { oldStart: 5, oldCount: 1, newCount: 1 },
    { oldStart: 8, oldCount: 2, newCount: 0 },
  ])
  assert.equal(mapLine(ranges, 1), 1)
  assert.equal(mapLine(ranges, 2), 2)
  assert.equal(mapLine(ranges, 3), 5)
  assert.equal(mapLine(ranges, 5), null)
  assert.equal(mapLine(ranges, 6), 8)
  assert.equal(mapLine(ranges, 8), null)
  assert.equal(mapLine(ranges, 10), 10)
})

test('remapLines moves a comment, or reports its lines changed', () => {
  const lines = [{ kind: '-', old: 4, new: null, text: 'o' }, { kind: '+', old: null, new: 6, text: 'n' }]
  const moved = remapLines(lines, parseHunkRanges('@@ -1,0 +2,3 @@'))
  assert.deepEqual(moved.map((l) => l.new), [null, 9])
  assert.equal(remapLines(lines, parseHunkRanges('@@ -6 +6 @@')), null)
  // A line equal to one elsewhere in the file does not keep it alive (the old includes() bug)
  assert.equal(remapLines([{ kind: '+', new: 3, text: '}' }], parseHunkRanges('@@ -3 +3 @@')), null)
  // Removed lines only: nothing to follow
  assert.equal(remapLines([{ kind: '-', old: 2, new: null, text: 'x' }], []), null)
})

test('rowsOf says how many lines it cut, and shows all with no limit', () => {
  const big = { hunks: [{ header: '@@', lines: Array.from({ length: MAX_LINES_PER_FILE + 5 }, (_, i) => ({ kind: '+', old: null, new: i + 1, text: '' })) }] }
  const rows = rowsOf(big)
  assert.deepEqual(rows[rows.length - 1], { type: 'cut', hidden: 5 })
  assert.equal(rowsOf(big, Infinity).filter((r) => r.type === 'line').length, MAX_LINES_PER_FILE + 5)
  assert.equal(linesBetween(big, MAX_LINES_PER_FILE + 2, MAX_LINES_PER_FILE + 3).length, 2)
})

test('git output parsers', () => {
  assert.deepEqual(changedPaths(' M a.js\0?? dir/new file.txt\0D  gone\0'), ['a.js', 'dir/new file.txt', 'gone'])
  assert.deepEqual(parseLsTree('100644 blob abc123\ta b.js\x00040000 tree def\tdir\0'), { 'a b.js': 'abc123' })
  assert.equal(pickDefaultBranch('main\norigin/master\n'), 'origin/master')
  assert.equal(pickDefaultBranch('main\n'), 'main')
  assert.equal(pickDefaultBranch(''), null)
})

test('isSafeRelPath', () => {
  assert.ok(isSafeRelPath('src/a..b.js'))
  assert.ok(!isSafeRelPath('../x'))
  assert.ok(!isSafeRelPath('a/../../x'))
  assert.ok(!isSafeRelPath('/etc/passwd'))
})

test('remoteCommand quotes for the remote shell', () => {
  assert.equal(shellQuote("it's"), "'it'\\''s'")
  assert.equal(
    remoteCommand('~/src/my app', ['git', 'add', '--pathspec-from-file=-'], { GIT_INDEX_FILE: '/r/.git/x y' }),
    `cd "$HOME"/'src/my app' && env GIT_INDEX_FILE='/r/.git/x y' git add --pathspec-from-file=-`,
  )
  assert.equal(remoteCommand('', ['git', 'status']), 'git status')
})

test('prReviewPayload sends outdated comments in the body', () => {
  const p = prReviewPayload([
    { path: 'a', lines: [{ kind: '+', new: 1 }], body: 'ok' },
    { path: 'a', lines: [{ kind: '+', new: 2 }], body: 'old', outdated: true, location: 'a:2 (outdated)', snippet: '+x' },
  ])
  assert.equal(p.comments.length, 1)
  assert.match(p.body, /a:2 \(outdated\)/)
})

test('parseArgs', () => {
  assert.deepEqual(parseArgs(''), { sub: 'open', rest: '' })
  assert.deepEqual(parseArgs(' Submit --pr '), { sub: 'submit', rest: '--pr' })
})
