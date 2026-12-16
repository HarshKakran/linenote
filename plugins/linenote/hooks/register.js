// linenote: an Agents-window style review pane for Claude Code.
// /changes opens a pane with the files Claude changed, their diff, inline
// comments on lines, reviewed marks, and per-file undo. Comments go to
// Claude by default, or to the GitHub pull request.

import {
  parseDiff,
  rowsOf,
  lineCount,
  linesBetween,
  locationOf,
  snippetOf,
  feedbackPrompt,
  prReviewPayload,
  prReviewBodyOnly,
  parseHunkRanges,
  remapLines,
  changedPaths,
  parseLsTree,
  pickDefaultBranch,
  isSafeRelPath,
  remoteCommand,
  parseArgs,
  MAX_LINES_PER_FILE,
} from './lib.js'

const PANE = 'linenote'
const SCOPES = [
  { value: 'turn', label: 'Last turn' },
  { value: 'session', label: 'This session' },
  { value: 'uncommitted', label: 'Uncommitted' },
  { value: 'branch', label: 'Branch' },
]
// Tools whose calls can change files; the pane refreshes after them
const EDITING_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash'])
const REFRESH_DELAY_MS = 800

// Options from the manifest's userConfig
let opts = {}
const remoteHost = () => (opts.remoteHost || '').trim()

// Repository and snapshots
let root = null // repository root (on the remote host in remote mode), or null outside git
let rootError = '' // why root could not be found
let gitDir = null
let branch = '' // current branch, or "detached at <sha>"
let sessionSnap = null // tree of the working tree when the session started
let turnSnap = null // tree of the working tree when the last turn started
let nowTree = null // tree the pane's diff was made from

// What the pane shows
let scope = 'turn'
let target = 'claude' // where comments go: 'claude' or 'pr'
let files = []
let current = null // path of the file whose diff is open
let anchor = null // { path, index } first selected line
let focusEnd = null // index of the other end of the selection
let comments = [] // { id, path, location, snippet, lines, body, sent, blob, outdated }
let reviewed = {} // path -> blob id when it was marked reviewed
let expanded = new Set() // paths whose whole diff is shown, past MAX_LINES_PER_FILE
let confirmUndo = null // path waiting for a second press to undo
let status = '' // one line under the header
let error = '' // the last git failure, shown in place of the diff
let loading = false
let inflight = null // the refresh running now
let again = false // a refresh was asked for while one ran
let refreshTimer = null
let nextId = 1

// ---------- running commands, here or on the remote host ----------

// Run argv in the repository: locally, or through ssh when remoteHost is set.
async function sh($, argv, init = {}) {
  const host = remoteHost()
  const dir = root || (host ? (opts.remoteRoot || '').trim() : null)
  try {
    if (host) {
      const ssh = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10']
      if (opts.sshMultiplex !== false) {
        ssh.push('-o', 'ControlMaster=auto', '-o', 'ControlPath=~/.ssh/linenote-%C', '-o', 'ControlPersist=120')
      }
      const run = { timeoutMs: init.timeoutMs || 60000 }
      if (init.stdin != null) run.stdin = init.stdin
      return await $.process.run([...ssh, host, remoteCommand(dir, argv, init.env)], run)
    }
    const run = {}
    if (dir) run.cwd = dir
    if (init.env) run.env = init.env
    if (init.stdin != null) run.stdin = init.stdin
    if (init.timeoutMs) run.timeoutMs = init.timeoutMs
    return await $.process.run(argv, run)
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: String(err && err.message ? err.message : err) }
  }
}

const git = ($, args, init) => sh($, ['git', ...args], init)

// The first line of a failed call's error, for the pane.
function failure(what, r) {
  const msg = ((r && (r.stderr || r.stdout)) || '').trim().split('\n')[0]
  return what + ' failed' + (msg ? ': ' + msg : ' (exit ' + (r ? r.exitCode : '?') + ')')
}

function where() {
  return (remoteHost() ? remoteHost() + ':' : '') + (root || '')
}

async function findRoot($) {
  if (root) return root
  if (remoteHost() && !(opts.remoteRoot || '').trim()) {
    rootError = 'Remote mode needs remoteRoot as well as remoteHost (the repository path on ' + remoteHost() + ').'
    return null
  }
  const r = await git($, ['rev-parse', '--show-toplevel', '--absolute-git-dir'])
  if (r.exitCode !== 0) {
    rootError = remoteHost() ? failure('git on ' + remoteHost(), r) : 'Not a git repository.'
    return null
  }
  const [top, gd] = r.stdout.trim().split('\n')
  root = top.trim()
  gitDir = gd.trim()
  rootError = ''
  // Earlier versions left this behind
  await sh($, ['rm', '-f', gitDir + '/linenote.index'])
  return root
}

async function currentBranch($) {
  const b = await git($, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (b.exitCode === 0) return b.stdout.trim()
  const sha = await git($, ['rev-parse', '--short', 'HEAD'])
  return sha.exitCode === 0 ? 'detached at ' + sha.stdout.trim() : 'no commits yet'
}

// Snapshot the whole working tree (tracked and untracked, minus ignored
// files) as a git tree object, without touching the real index: copy the
// index to a temporary one and stage into it only the paths `git status`
// reports changed, which uses the fsmonitor and untracked cache where the
// repository has them. Resolves to { tree } or { error }.
async function snapshot($) {
  if (!(await findRoot($))) return { error: rootError }
  const st = await git($, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'], {
    timeoutMs: 120000,
  })
  if (st.exitCode !== 0) return { error: failure('git status (snapshot)', st) }
  const paths = changedPaths(st.stdout)
  const idx = gitDir + '/linenote-' + Math.random().toString(36).slice(2, 10) + '.index'
  try {
    // A repository with no commits and nothing staged has no index yet
    await sh($, ['cp', gitDir + '/index', idx])
    const env = { GIT_INDEX_FILE: idx }
    if (paths.length) {
      const add = await git($, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        env,
        stdin: paths.join('\0') + '\0',
        timeoutMs: 120000,
      })
      if (add.exitCode !== 0) return { error: failure('git add (snapshot)', add) }
    }
    const tree = await git($, ['write-tree'], { env })
    if (tree.exitCode !== 0) return { error: failure('git write-tree (snapshot)', tree) }
    return { tree: tree.stdout.trim() }
  } finally {
    await sh($, ['rm', '-f', idx])
  }
}

// The default branch: the defaultBranch option, origin/HEAD, or the first
// of origin/main, origin/master, main, master that exists.
async function defaultBranch($) {
  if ((opts.defaultBranch || '').trim()) return { ref: opts.defaultBranch.trim() }
  const head = await git($, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  if (head.exitCode === 0 && head.stdout.trim()) return { ref: head.stdout.trim() }
  const refs = await git($, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/remotes/origin/main',
    'refs/remotes/origin/master',
    'refs/heads/main',
    'refs/heads/master',
  ])
  const ref = refs.exitCode === 0 ? pickDefaultBranch(refs.stdout) : null
  if (ref) return { ref }
  return {
    error: 'Could not find the default branch for the Branch view. Run `git remote set-head origin -a`, or set the defaultBranch option.',
  }
}

// The tree or commit a scope diffs against: { base } or { error }.
async function baseOf($, which) {
  if (which === 'turn') return { base: turnSnap || sessionSnap || 'HEAD' }
  if (which === 'session') return { base: sessionSnap || 'HEAD' }
  if (which === 'uncommitted') return { base: 'HEAD' }
  // branch: everything since the branch left the default branch
  const def = await defaultBranch($)
  if (def.error) return def
  const mb = await git($, ['merge-base', 'HEAD', def.ref])
  if (mb.exitCode !== 0) return { error: failure('git merge-base HEAD ' + def.ref, mb) }
  return { base: mb.stdout.trim(), label: def.ref }
}

// Blob ids of `paths` in `tree`, in one call: { path: id }. A path missing
// from the result is not in the tree.
async function blobsIn($, tree, paths) {
  if (!tree || !paths.length) return {}
  const r = await git($, ['ls-tree', '-z', tree, '--', ...paths])
  return r.exitCode === 0 ? parseLsTree(r.stdout) : {}
}

// ---------- refresh ----------

// Refresh the pane. Calls while one runs coalesce into one more run.
function refresh($) {
  if (inflight) {
    again = true
    return inflight
  }
  inflight = (async () => {
    try {
      do {
        again = false
        await refreshOnce($)
      } while (again)
    } finally {
      inflight = null
      loading = false
      $.ui.invalidate('ui.render')
    }
  })()
  return inflight
}

// Refresh shortly after a tool that may have edited files, once per burst.
function scheduleRefresh($) {
  if (refreshTimer) refreshTimer.cancel()
  refreshTimer = $.clock.after(REFRESH_DELAY_MS, async () => {
    refreshTimer = null
    if (await paneOpen($)) await refresh($)
  })
}

async function paneOpen($) {
  const open = await $.ui.panes()
  return open.some((p) => p.id === PANE)
}

async function refreshOnce($) {
  loading = true
  error = ''
  status = ''
  $.ui.invalidate('ui.render')
  if (!(await findRoot($))) {
    files = []
    error = rootError
    return
  }
  branch = await currentBranch($)
  const snap = await snapshot($)
  const b = snap.tree ? await baseOf($, scope) : {}
  if (!snap.tree) error = snap.error
  else if (b.error) error = b.error
  let d = null
  if (!error) {
    d = await git($, ['diff', '--no-color', '--no-ext-diff', '-M', b.base, snap.tree], { timeoutMs: 120000 })
    if (d.exitCode !== 0) error = failure('git diff ' + b.base.slice(0, 12) + '..' + snap.tree.slice(0, 12), d)
  }
  if (error) {
    files = []
    return
  }
  nowTree = snap.tree
  files = parseDiff(d.stdout)
  if (!files.find((f) => f.path === current)) current = files.length ? files[0].path : null
  if (anchor && anchor.path !== current) clearSelection()
  confirmUndo = null

  // One ls-tree for every file with a reviewed mark or a comment
  const paths = new Set(Object.keys(reviewed))
  for (const c of comments) if (c.path) paths.add(c.path)
  const blobs = await blobsIn($, nowTree, [...paths])

  // Reviewed marks clear when the file changes again
  for (const path of Object.keys(reviewed)) {
    if (blobs[path] !== reviewed[path]) delete reviewed[path]
  }

  // Comments follow their lines when the file changes elsewhere. Once a
  // line they are on changes, sent ones are done and pending ones are
  // marked outdated.
  const kept = []
  for (const c of comments) {
    const blob = c.path ? blobs[c.path] || null : null
    if (c.kind === 'reply' || blob === c.blob) {
      kept.push(c)
      continue
    }
    let moved = null
    if (blob && c.blob) {
      const r = await git($, ['diff', '--no-color', '--no-ext-diff', '-U0', c.blob, blob])
      if (r.exitCode === 0) moved = remapLines(c.lines, parseHunkRanges(r.stdout))
    }
    c.blob = blob
    if (moved) {
      c.lines = moved
      c.location = locationOf(c.path, moved) + (c.outdated ? ' (outdated)' : '')
      kept.push(c)
    } else if (!c.sent) {
      if (!c.outdated) c.location += ' (outdated)'
      c.outdated = true
      kept.push(c)
    }
  }
  comments = kept

  if (b.label) status = 'Since ' + b.label + ' (merge base ' + b.base.slice(0, 8) + ')'
  if (!files.length) status = (status ? status + '. ' : '') + 'No changes in this view.'
}

function clearSelection() {
  anchor = null
  focusEnd = null
}

// ---------- actions ----------

async function addComment($, body) {
  const text = body.trim()
  if (!text || !anchor) return
  const file = files.find((f) => f.path === anchor.path)
  if (!file) return
  const lines = linesBetween(file, anchor.index, focusEnd == null ? anchor.index : focusEnd)
  const blobs = await blobsIn($, nowTree, [file.path])
  comments.push({
    id: nextId++,
    path: file.path,
    location: locationOf(file.path, lines),
    snippet: snippetOf(lines),
    lines,
    body: text,
    sent: false,
    blob: blobs[file.path] || null,
  })
  clearSelection()
  $.ui.invalidate('ui.render')
}

// A comment on part of Claude's reply in the conversation.
function addReplyComment(quote, body) {
  comments.push({
    id: nextId++,
    kind: 'reply',
    path: null,
    location: 'Claude reply',
    snippet: quote.trim(),
    lines: [],
    body: body.trim(),
    sent: false,
  })
}

// /comment: comment on the text selected in the transcript. With text,
// the comment joins the pending list; without, the prompt is prefilled
// with the quote so the reply can be typed and sent at once.
async function commentOnSelection($, body) {
  const sel = await $.ui.selection()
  if (!sel || !sel.text || !sel.text.trim()) {
    return 'Select part of a reply with the mouse first (needs fullscreen: /tui fullscreen), then run /comment.'
  }
  if (body && body.trim()) {
    addReplyComment(sel.text, body)
    $.ui.invalidate('ui.render')
    const n = comments.filter((c) => !c.sent).length
    return 'Comment added. ' + n + ' pending; send them with /changes submit or the pane.'
  }
  const quote = sel.text.trim().split('\n').map((l) => '> ' + l).join('\n')
  await $.prompt.fill({ text: quote + '\n\n', mode: 'replace' })
  return 'Quote placed in the prompt; type your comment and press Enter.'
}

async function submit($, to) {
  const pending = comments.filter((c) => !c.sent)
  if (!pending.length) {
    $.ui.toast('No new comments to send.')
    return 'No new comments to send.'
  }
  if (to === 'pr') {
    const forPr = pending.filter((c) => c.kind !== 'reply')
    if (!forPr.length) {
      $.ui.toast('Only diff comments can go to the PR; send reply comments to Claude.')
      return 'Only diff comments can go to the PR; send reply comments to Claude.'
    }
    return submitToPr($, forPr)
  }
  for (const c of pending) c.sent = true
  comments = comments.filter((c) => c.kind !== 'reply')
  $.ui.invalidate('ui.render')
  // Not awaited: it resolves only when the turn starts
  $.prompt.submit({ text: feedbackPrompt(pending), asUser: true })
  const msg = 'Sent ' + pending.length + ' comment' + (pending.length === 1 ? '' : 's') + ' to Claude.'
  $.ui.toast(msg)
  return msg
}

async function submitToPr($, pending) {
  const view = await sh($, ['gh', 'pr', 'view', '--json', 'number,headRefOid,url'])
  if (view.exitCode !== 0) {
    const msg = 'No pull request found for this branch (needs the GitHub CLI, signed in' + (remoteHost() ? ', on ' + remoteHost() : '') + '): ' + failure('gh pr view', view)
    $.ui.toast(msg)
    return msg
  }
  let pr
  try {
    pr = JSON.parse(view.stdout)
  } catch {
    pr = null
  }
  if (!pr || !pr.number) {
    const msg = 'Could not read the pull request from gh: ' + view.stdout.trim().slice(0, 120)
    $.ui.toast(msg)
    return msg
  }
  const repo = await sh($, ['gh', 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'])
  if (repo.exitCode !== 0 || !repo.stdout.trim()) {
    const msg = failure('Reading the repository name from gh', repo)
    $.ui.toast(msg)
    return msg
  }
  const endpoint = 'repos/' + repo.stdout.trim() + '/pulls/' + pr.number + '/reviews'
  const post = (payload) => sh($, ['gh', 'api', '-X', 'POST', endpoint, '--input', '-'], { stdin: JSON.stringify(payload) })
  let r = await post(prReviewPayload(pending, pr.headRefOid))
  let how = pending.some((c) => c.outdated) ? 'inline (outdated ones in the review body)' : 'inline'
  if (r.exitCode !== 0) {
    r = await post(prReviewBodyOnly(pending, pr.headRefOid))
    how = 'in one review body'
  }
  if (r.exitCode !== 0) {
    const msg = 'GitHub refused the review: ' + (r.stderr || '').trim().slice(0, 200)
    $.ui.toast(msg)
    return msg
  }
  comments = comments.filter((c) => !pending.includes(c))
  $.ui.invalidate('ui.render')
  const msg = 'Posted ' + pending.length + ' comment' + (pending.length === 1 ? '' : 's') + ' ' + how + ' on PR #' + pr.number + '.'
  $.ui.toast(msg)
  return msg
}

async function toggleReviewed($, path) {
  if (reviewed[path]) delete reviewed[path]
  else reviewed[path] = (await blobsIn($, nowTree, [path]))[path] || 'missing'
  $.ui.invalidate('ui.render')
}

// Put one file back as it was at the start of the current view. Only a
// file the view lists can be undone, and its content first goes into the
// object database, so the message names a blob that brings it back.
async function undoFile($, path) {
  if (!(await findRoot($))) return rootError
  const file = files.find((f) => f.path === path)
  if (!file) return path + ' has no changes in this view; nothing to undo.'
  const oldPath = file.oldPath || path
  if (!isSafeRelPath(path) || !isSafeRelPath(oldPath)) return 'Refusing to undo a path outside the repository: ' + path
  const b = await baseOf($, scope)
  if (b.error) return 'Undo failed: ' + b.error
  const saved = await git($, ['hash-object', '-w', '--', path])
  const backup = saved.exitCode === 0 ? saved.stdout.trim() : null
  const existed = (await git($, ['cat-file', '-e', b.base + ':' + oldPath])).exitCode === 0
  if (existed) {
    const r = await git($, ['restore', '--source=' + b.base, '--worktree', '--', oldPath])
    if (r.exitCode !== 0) return failure('Undo (git restore)', r)
  }
  if (!existed || oldPath !== path) {
    const r = await sh($, ['rm', '-f', '--', path])
    if (r.exitCode !== 0) return failure('Undo (rm)', r)
  }
  comments = comments.filter((c) => c.path !== path)
  delete reviewed[path]
  await refresh($)
  const label = SCOPES.find((s) => s.value === scope).label
  let msg = 'Restored ' + path + ' to how it was at the start of "' + label + '".'
  if (backup) msg += ' Its previous content is blob ' + backup.slice(0, 12) + ': git cat-file -p ' + backup + ' > ' + path
  $.ui.log(msg)
  return msg
}

async function openPane($) {
  await $.ui.open({ id: PANE, title: 'Changes', focus: true, closeOnEscape: true })
  await refresh($)
}

// ---------- drawing ----------

const lineColor = { '+': 'green', '-': 'red', ' ': undefined }

// Whether a comment is drawn under this diff row: the last line it is on,
// by new line number, or by old number for a comment on removed lines.
function onRow(c, row) {
  const last = c.lines[c.lines.length - 1]
  if (!last || c.outdated) return false
  if (last.new != null) return row.kind !== '-' && row.new === last.new
  return row.kind === '-' && row.old === last.old
}

function commentNote(c) {
  if (c.outdated) return '  (outdated: its lines changed)'
  return c.sent ? '  (sent, waiting for a change)' : ''
}

function numberCell(l) {
  const n = l.new != null ? l.new : l.old
  return String(n).padStart(4, ' ')
}

export function register(on, options) {
  opts = options || {}

  on('session.start', async ($, e, next) => {
    const result = await next(e)
    sessionSnap = (await snapshot($)).tree || null
    turnSnap = sessionSnap
    const saved = await $.store.get('target')
    if (saved === 'pr' || saved === 'claude') target = saved
    try {
      await $.command.register({
        name: 'changes',
        description: 'Review changes: open the pane, or refresh, submit [--pr], undo <path>, scope <turn|session|uncommitted|branch>',
        argumentHint: '[refresh | submit [--pr] | undo <path> | scope <name>]',
        immediate: true,
      })
    } catch (err) {
      $.ui.log('could not register /changes: ' + String(err))
    }
    try {
      await $.command.register({
        name: 'comment',
        description: 'Comment on the part of a reply you selected: /comment <text> adds it to the review, /comment alone quotes it in the prompt',
        argumentHint: '[your comment]',
        immediate: true,
      })
    } catch (err) {
      $.ui.log('could not register /comment: ' + String(err))
    }
    return result
  })

  // Snapshot before each of your turns, so "Last turn" shows only its edits
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      const snap = await snapshot($)
      if (snap.tree) turnSnap = snap.tree
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && (await paneOpen($))) await refresh($)
    return result
  })

  // Keep the pane current while a turn runs: refresh after any tool that
  // may have edited files, subagents' included, once per burst of calls.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (opts.refreshAfterEdits !== false && EDITING_TOOLS.has(e.tool)) scheduleRefresh($)
    return result
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'changes' }, async ($, e) => {
    const { sub, rest } = parseArgs(e.args)
    if (sub === 'open') {
      await openPane($)
      return {}
    }
    if (sub === 'submit') {
      const to = /--pr\b/.test(rest) ? 'pr' : /--claude\b/.test(rest) ? 'claude' : target
      return { text: await submit($, to), isTextDisplayOnly: true }
    }
    if (sub === 'refresh') {
      await refresh($)
      return { text: error || 'Refreshed: ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' changed in ' + where() + '.', isTextDisplayOnly: true }
    }
    if (sub === 'undo') {
      const yes = /(^|\s)--yes(\s|$)/.test(rest)
      const path = rest.replace(/(^|\s)--yes(?=\s|$)/, ' ').trim()
      if (!path) return { text: 'Usage: /changes undo <path> [--yes]', isTextDisplayOnly: true }
      await refresh($)
      if (!files.some((f) => f.path === path)) {
        return { text: error || path + ' has no changes in this view; nothing to undo.', isTextDisplayOnly: true }
      }
      if (!yes) {
        const label = SCOPES.find((s) => s.value === scope).label
        let answer = null
        try {
          answer = await $.ui.ask('Undo ' + path + ' back to how it was at the start of "' + label + '"? This overwrites the file on disk.', [
            'Undo the file',
            'Keep it',
          ])
        } catch {
          answer = null
        }
        if (answer !== 'Undo the file') return { text: 'Undo cancelled. Add --yes to skip the question.', isTextDisplayOnly: true }
      }
      return { text: await undoFile($, path), isTextDisplayOnly: true }
    }
    if (sub === 'scope') {
      if (!SCOPES.some((s) => s.value === rest)) return { text: 'Scopes: turn, session, uncommitted, branch', isTextDisplayOnly: true }
      scope = rest
      await openPane($)
      return {}
    }
    if (sub === 'target') {
      if (rest !== 'claude' && rest !== 'pr') return { text: 'Usage: /changes target <claude|pr>', isTextDisplayOnly: true }
      target = rest
      await $.store.set('target', target)
      $.ui.invalidate('ui.render')
      return { text: 'Comments now go to ' + (target === 'pr' ? 'the GitHub pull request' : 'Claude') + ' by default.', isTextDisplayOnly: true }
    }
    return { text: 'Usage: /changes [refresh | submit [--pr|--claude] | undo <path> [--yes] | scope <turn|session|uncommitted|branch> | target <claude|pr>]', isTextDisplayOnly: true }
  })

  on('command.run', { command: 'comment' }, async ($, e) => {
    return { text: await commentOnSelection($, e.args || ''), isTextDisplayOnly: true }
  })

  // Desktop app: right-click selected text in the conversation
  on('ui.render', { component: 'ContextMenu' }, async ($, e, next) => {
    const sel = e.props && e.props.selection
    if (!sel || !sel.text || !sel.text.trim()) return next(e)
    const { Button, Text } = $.ui.resolve(e)
    const quote = sel.text
    return Button({
      key: 'linenote-quote',
      label: 'Comment on selection',
      onPress: async () => {
        const q = quote.trim().split('\n').map((l) => '> ' + l).join('\n')
        await $.prompt.fill({ text: q + '\n\n', mode: 'replace' })
      },
      children: [Text({ dimColor: true, children: ['Quote it in the prompt and type your comment'] })],
    })
  })

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e)
    const { Box, Text, Button, Input, Select } = $.ui.resolve(e)
    const redraw = () => $.ui.invalidate('ui.render')
    const children = []

    // Header: which repository and branch, then scope, where comments go, refresh
    if (root) {
      children.push(
        Text({ dimColor: true, wrap: 'truncate-start', children: [where() + '  ·  ' + (branch || '…')] }),
      )
    }
    children.push(
      Box({
        flexDirection: 'row',
        columnGap: 2,
        children: [
          Select({
            key: 'scope',
            label: 'View',
            value: scope,
            options: SCOPES,
            onSelect: (v) => {
              scope = v
              refresh($)
            },
          }),
          Button({
            key: 'target',
            label: 'Send to: ' + (target === 'pr' ? 'PR' : 'Claude'),
            hotkey: 't',
            plain: true,
            onPress: async () => {
              target = target === 'pr' ? 'claude' : 'pr'
              redraw()
              await $.store.set('target', target)
            },
          }),
          Button({ key: 'refresh', label: loading ? 'Refreshing…' : 'Refresh', hotkey: 'f', plain: true, onPress: () => refresh($) }),
        ],
      }),
    )
    if (loading) children.push(Text({ dimColor: true, children: ['Loading…'] }))
    if (error) children.push(Text({ color: 'red', wrap: 'wrap', children: [error] }))
    if (status) children.push(Text({ dimColor: true, children: [status] }))

    // File list
    const done = files.filter((f) => reviewed[f.path]).length
    if (files.length) {
      children.push(Text({ bold: true, children: ['Files ' + files.length + ' · reviewed ' + done + '/' + files.length] }))
      for (const f of files) {
        const mark = reviewed[f.path] ? '✓' : '·'
        let tag = f.status === 'added' ? ' (new)' : f.status === 'deleted' ? ' (deleted)' : f.status === 'renamed' ? ' (renamed)' : ''
        if (!expanded.has(f.path) && lineCount(f) > MAX_LINES_PER_FILE) tag += ' (long)'
        const count = comments.filter((c) => c.path === f.path && !c.sent).length
        children.push(
          Button({
            key: 'file:' + f.path,
            plain: true,
            onPress: () => {
              current = f.path
              clearSelection()
              confirmUndo = null
              redraw()
            },
            children: [
              Text({
                bold: f.path === current,
                wrap: 'truncate-start',
                children: [mark + ' ' + f.path + tag + '  +' + f.add + ' -' + f.del + (count ? '  💬' + count : '')],
              }),
            ],
          }),
        )
      }
    }

    // The open file's diff, with inline comments and the comment field
    const file = files.find((f) => f.path === current)
    if (file) {
      children.push(Text({ children: [' '] }))
      children.push(
        Box({
          flexDirection: 'row',
          columnGap: 2,
          children: [
            Text({ bold: true, wrap: 'truncate-start', children: [file.path] }),
            Button({
              key: 'reviewed',
              label: reviewed[file.path] ? 'Unmark reviewed' : 'Mark reviewed',
              hotkey: 'r',
              plain: true,
              onPress: () => toggleReviewed($, file.path),
            }),
            Button({
              key: 'undo',
              label: confirmUndo === file.path ? 'Press u again to undo this file' : 'Undo file',
              hotkey: 'u',
              plain: true,
              onPress: async () => {
                if (confirmUndo !== file.path) {
                  confirmUndo = file.path
                  redraw()
                  return
                }
                confirmUndo = null
                $.ui.toast(await undoFile($, file.path))
              },
            }),
          ],
        }),
      )
      if (file.binary) children.push(Text({ dimColor: true, children: ['Binary file, no line view.'] }))

      const lo = anchor ? Math.min(anchor.index, focusEnd == null ? anchor.index : focusEnd) : -1
      const hi = anchor ? Math.max(anchor.index, focusEnd == null ? anchor.index : focusEnd) : -1
      const limit = expanded.has(file.path) ? Infinity : MAX_LINES_PER_FILE
      const shown = new Set() // comments drawn under a line
      for (const row of rowsOf(file, limit)) {
        if (row.type === 'hunk') {
          children.push(Text({ color: 'cyan', dimColor: true, wrap: 'truncate-end', children: [row.header] }))
          continue
        }
        if (row.type === 'cut') {
          children.push(
            Button({
              key: 'more:' + file.path,
              label: '… ' + row.hidden + ' more line' + (row.hidden === 1 ? '' : 's') + ' not shown. Show all',
              hotkey: 'm',
              plain: true,
              onPress: () => {
                expanded.add(file.path)
                redraw()
              },
            }),
          )
          continue
        }
        const selected = row.index >= lo && row.index <= hi
        children.push(
          Button({
            key: 'line:' + row.index,
            plain: true,
            onPress: () => {
              if (!anchor) anchor = { path: file.path, index: row.index }
              else if (anchor.index === row.index && focusEnd == null) clearSelection()
              else focusEnd = row.index
              redraw()
            },
            children: [
              Text({
                color: lineColor[row.kind],
                inverse: selected,
                wrap: 'truncate-end',
                children: [numberCell(row) + ' ' + row.kind + ' ' + row.text],
              }),
            ],
          }),
        )
        // Comments already on this line show under it
        for (const c of comments) {
          if (c.path !== file.path) continue
          if (onRow(c, row)) {
            shown.add(c.id)
            children.push(
              Box({
                flexDirection: 'row',
                columnGap: 1,
                children: [
                  Button({
                    key: 'del:' + c.id,
                    label: 'x',
                    plain: true,
                    onPress: () => {
                      comments = comments.filter((x) => x.id !== c.id)
                      redraw()
                    },
                  }),
                  Text({ color: 'yellow', wrap: 'wrap', children: ['💬 ' + c.body + commentNote(c)] }),
                ],
              }),
            )
          }
        }
        // The comment field sits right under the end of the selection
        if (anchor && anchor.path === file.path && row.index === hi) {
          children.push(
            Input({
              key: 'comment',
              label: 'Comment on ' + locationOf(file.path, linesBetween(file, lo, hi)),
              placeholder: 'Type and press Enter (select another line first to make a range)',
              value: '',
              submitLabel: 'add',
              onSubmit: (v) => addComment($, v),
            }),
          )
        }
      }

      // Comments whose lines are not in the diff any more (outdated, or
      // moved outside the hunks shown) are listed under it
      const others = comments.filter((c) => c.path === file.path && !shown.has(c.id))
      if (others.length) {
        children.push(Text({ dimColor: true, children: ['Other comments on this file'] }))
        for (const c of others) {
          children.push(
            Box({
              flexDirection: 'row',
              columnGap: 1,
              children: [
                Button({
                  key: 'del:' + c.id,
                  label: 'x',
                  plain: true,
                  onPress: () => {
                    comments = comments.filter((x) => x.id !== c.id)
                    redraw()
                  },
                }),
                Text({ color: 'yellow', wrap: 'wrap', children: ['💬 ' + c.location + ': ' + c.body + commentNote(c)] }),
              ],
            }),
          )
        }
      }
    }

    // Comments on Claude's replies (from /comment)
    const replies = comments.filter((c) => c.kind === 'reply')
    if (replies.length) {
      children.push(Text({ children: [' '] }))
      children.push(Text({ bold: true, children: ['Comments on replies ' + replies.length] }))
      for (const c of replies) {
        children.push(
          Box({
            flexDirection: 'row',
            columnGap: 1,
            children: [
              Button({
                key: 'del:' + c.id,
                label: 'x',
                plain: true,
                onPress: () => {
                  comments = comments.filter((x) => x.id !== c.id)
                  redraw()
                },
              }),
              Text({ color: 'yellow', wrap: 'truncate-end', children: ['“' + c.snippet.split('\n')[0] + '” → ' + c.body] }),
            ],
          }),
        )
      }
    }

    // Footer: pending comments and submit
    const pending = comments.filter((c) => !c.sent)
    children.push(Text({ children: [' '] }))
    children.push(
      Box({
        flexDirection: 'row',
        columnGap: 2,
        children: [
          Button({
            key: 'submit',
            label: 'Submit ' + pending.length + ' comment' + (pending.length === 1 ? '' : 's') + ' to ' + (target === 'pr' ? 'PR' : 'Claude'),
            hotkey: 's',
            plain: true,
            onPress: () => submit($, target),
          }),
          Button({
            key: 'clear',
            label: 'Clear selection',
            hotkey: 'c',
            plain: true,
            onPress: () => {
              clearSelection()
              redraw()
            },
          }),
        ],
      }),
    )
    children.push(Text({ dimColor: true, wrap: 'wrap', children: ['↑↓ move · Enter selects a line (again on another line for a range) · Tab to the comment field · Esc closes'] }))

    return Box({ flexDirection: 'column', children })
  })
}
