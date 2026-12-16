// Pure helpers for the linenote mod. Nothing here calls the mods API,
// so every function can be unit tested on plain strings.

// Most diff lines a file shows in the pane before it is cut off.
export const MAX_LINES_PER_FILE = 600

// Parse `git diff --no-color` output into files, hunks, and lines.
// Each line carries its old and new line numbers (null where it has none).
export function parseDiff(text) {
  const files = []
  let file = null
  let hunk = null
  let oldNo = 0
  let newNo = 0
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(raw)
      file = {
        path: m ? m[2] : raw.slice(11),
        oldPath: m ? m[1] : null,
        status: 'modified',
        binary: false,
        add: 0,
        del: 0,
        hunks: [],
      }
      files.push(file)
      hunk = null
      continue
    }
    if (!file) continue
    if (!hunk) {
      if (raw.startsWith('new file mode')) file.status = 'added'
      else if (raw.startsWith('deleted file mode')) file.status = 'deleted'
      else if (raw.startsWith('rename from ')) { file.status = 'renamed'; file.oldPath = raw.slice(12) }
      else if (raw.startsWith('rename to ')) file.path = raw.slice(10)
      else if (raw.startsWith('Binary files ')) file.binary = true
      else if (raw.startsWith('--- ') || raw.startsWith('+++ ')) { /* header */ }
    }
    if (raw.startsWith('@@')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw)
      if (!m) continue
      oldNo = Number(m[1])
      newNo = Number(m[2])
      hunk = { header: raw, lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    const kind = raw[0]
    if (kind === '+') {
      hunk.lines.push({ kind: '+', old: null, new: newNo++, text: raw.slice(1) })
      file.add++
    } else if (kind === '-') {
      hunk.lines.push({ kind: '-', old: oldNo++, new: null, text: raw.slice(1) })
      file.del++
    } else if (kind === ' ') {
      hunk.lines.push({ kind: ' ', old: oldNo++, new: newNo++, text: raw.slice(1) })
    }
    // "\ No newline at end of file" and blank trailing lines are skipped
  }
  for (const f of files) if (f.status === 'modified' && f.oldPath && f.oldPath !== f.path) f.status = 'renamed'
  return files
}

// Flatten a file's hunks into display rows, with a stable index per line.
// Past `limit` lines the rest is replaced by one 'cut' row saying how many
// lines it hides.
export function rowsOf(file, limit = MAX_LINES_PER_FILE) {
  const rows = []
  let i = 0
  for (const h of file.hunks) {
    rows.push({ type: 'hunk', header: h.header })
    for (const l of h.lines) {
      if (i >= limit) {
        rows.push({ type: 'cut', hidden: lineCount(file) - i })
        return rows
      }
      rows.push({ type: 'line', index: i++, ...l })
    }
  }
  return rows
}

// The lines of a file between two line indexes, inclusive, in order.
export function linesBetween(file, a, b) {
  const lo = Math.min(a, b)
  const hi = Math.max(a, b)
  return rowsOf(file, Infinity).filter((r) => r.type === 'line' && r.index >= lo && r.index <= hi)
}

// How many diff lines a file has in all.
export function lineCount(file) {
  return file.hunks.reduce((n, h) => n + h.lines.length, 0)
}

// "src/a.ts:12" or "src/a.ts:12-15", using new line numbers where the
// range has any, and old ones (marked "old") for a range of removed lines.
export function locationOf(path, lines) {
  const news = lines.map((l) => l.new).filter((n) => n != null)
  if (news.length) {
    const lo = Math.min(...news)
    const hi = Math.max(...news)
    return path + ':' + (lo === hi ? lo : lo + '-' + hi)
  }
  const olds = lines.map((l) => l.old).filter((n) => n != null)
  const lo = Math.min(...olds)
  const hi = Math.max(...olds)
  return path + ':' + (lo === hi ? lo : lo + '-' + hi) + ' (removed lines)'
}

// A snippet of the commented lines in diff form.
export function snippetOf(lines) {
  return lines.map((l) => l.kind + l.text).join('\n')
}

// The prompt that sends every comment to Claude in one turn.
export function feedbackPrompt(comments) {
  const parts = [
    'Review feedback on your changes and replies. Work through each comment below.',
    'Where a comment asks for a change, make it. Where it asks a question, answer it without changing code.',
    'In diff snippets, lines starting with + are added, - removed, and a space unchanged.',
    '',
  ]
  comments.forEach((c, n) => {
    if (c.kind === 'reply') {
      parts.push(n + 1 + '. On this part of your earlier reply:')
      parts.push(c.snippet.split('\n').map((l) => '> ' + l).join('\n'))
    } else {
      parts.push(n + 1 + '. ' + c.location)
      parts.push('```diff')
      parts.push(c.snippet)
      parts.push('```')
    }
    parts.push('Comment: ' + c.body)
    parts.push('')
  })
  return parts.join('\n').trimEnd()
}

// The body of a GitHub pull request review that carries each comment
// inline where it can. Lines that only exist on the old side go on LEFT.
// Outdated comments (their lines changed since) go in the review body.
export function prReviewPayload(comments, commitId) {
  const outdated = comments.filter((c) => c.outdated)
  const inline = comments.filter((c) => !c.outdated).map((c) => {
    const news = c.lines.map((l) => l.new).filter((n) => n != null)
    const side = news.length ? 'RIGHT' : 'LEFT'
    const nums = news.length ? news : c.lines.map((l) => l.old).filter((n) => n != null)
    const lo = Math.min(...nums)
    const hi = Math.max(...nums)
    const out = { path: c.path, line: hi, side, body: c.body }
    if (lo !== hi) {
      out.start_line = lo
      out.start_side = side
    }
    return out
  })
  let body = 'Review comments from linenote.'
  if (outdated.length) body += '\n\n' + outdated.map(bodyEntry).join('\n\n')
  const payload = { event: 'COMMENT', body, comments: inline }
  if (commitId) payload.commit_id = commitId
  return payload
}

function bodyEntry(c) {
  return '**' + c.location + '**\n```diff\n' + c.snippet + '\n```\n' + c.body
}

// Fallback when GitHub refuses inline comments (for example, lines that
// are not part of the pull request's diff): every comment in the body.
export function prReviewBodyOnly(comments, commitId) {
  const body = comments.map(bodyEntry).join('\n\n')
  const payload = { event: 'COMMENT', body: 'Review comments from linenote:\n\n' + body }
  if (commitId) payload.commit_id = commitId
  return payload
}

// Parse `git diff -U0` output into the changed ranges of the old file:
// [{ oldStart, oldCount, newCount }], in order.
export function parseHunkRanges(text) {
  const out = []
  for (const raw of text.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(raw)
    if (!m) continue
    out.push({
      oldStart: Number(m[1]),
      oldCount: m[2] == null ? 1 : Number(m[2]),
      newCount: m[4] == null ? 1 : Number(m[4]),
    })
  }
  return out
}

// Where line `n` of the old file is in the new one, given the ranges from
// parseHunkRanges; null when that line was changed or deleted.
export function mapLine(ranges, n) {
  let offset = 0
  for (const r of ranges) {
    // A pure insertion (oldCount 0) sits after line oldStart
    const before = r.oldCount === 0 ? n <= r.oldStart : n < r.oldStart
    if (before) break
    if (r.oldCount > 0 && n < r.oldStart + r.oldCount) return null
    offset += r.newCount - r.oldCount
  }
  return n + offset
}

// Move a comment's lines to where they are in the file's new version.
// Resolves to the moved lines, or null when any line it is on (added or
// unchanged) was itself changed or deleted. A comment on removed lines
// only has nothing to follow, so it counts as changed once the file is.
export function remapLines(lines, ranges) {
  if (!lines.some((l) => l.new != null)) return null
  const out = []
  for (const l of lines) {
    if (l.new == null) {
      out.push(l)
      continue
    }
    const n = mapLine(ranges, l.new)
    if (n == null) return null
    out.push({ ...l, new: n })
  }
  return out
}

// Paths `git status --porcelain=v1 -z --no-renames` lists: changed,
// deleted and untracked files, worktree against the index.
export function changedPaths(text) {
  const out = []
  for (const entry of text.split('\0')) {
    if (entry.length > 3) out.push(entry.slice(3))
  }
  return out
}

// `git ls-tree -z` output as { path: objectId } for blobs.
export function parseLsTree(text) {
  const out = {}
  for (const entry of text.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.*)$/s.exec(entry)
    if (m) out[m[2]] = m[1]
  }
  return out
}

// The default branch out of `git for-each-ref --format=%(refname:short)`
// over the usual candidates, best first; null when none exists.
export function pickDefaultBranch(text) {
  const have = new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))
  for (const ref of ['origin/main', 'origin/master', 'main', 'master']) if (have.has(ref)) return ref
  return null
}

// A path inside the repository: relative, with no '..' segment.
export function isSafeRelPath(path) {
  if (!path || path.startsWith('/') || path.includes('\0')) return false
  return !path.split('/').some((seg) => seg === '..')
}

// Quote one word for a POSIX shell.
export function shellQuote(word) {
  if (/^[A-Za-z0-9_\-+=.,:/@%]+$/.test(word)) return word
  return "'" + String(word).replace(/'/g, "'\\''") + "'"
}

// The command line ssh runs on the remote host: cd into `dir` (a leading
// "~/" stays the remote home), set `env`, run `argv`.
export function remoteCommand(dir, argv, env) {
  const parts = []
  if (dir) {
    const d = dir === '~' ? '"$HOME"' : dir.startsWith('~/') ? '"$HOME"/' + shellQuote(dir.slice(2)) : shellQuote(dir)
    parts.push('cd ' + d + ' &&')
  }
  const vars = Object.entries(env || {})
  if (vars.length) parts.push('env', ...vars.map(([k, v]) => k + '=' + shellQuote(v)))
  parts.push(...argv.map(shellQuote))
  return parts.join(' ')
}

// Parse the argument string of /changes into a subcommand and its rest.
export function parseArgs(args) {
  const t = (args || '').trim()
  if (!t) return { sub: 'open', rest: '' }
  const [sub, ...rest] = t.split(/\s+/)
  return { sub: sub.toLowerCase(), rest: rest.join(' ') }
}
