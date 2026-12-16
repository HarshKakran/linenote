// linenote: an Agents-window style review pane for Claude Code.
// /changes opens a pane with the files Claude changed, their diff, inline
// comments on lines, reviewed marks, and per-file undo. Comments go to
// Claude by default, or to the GitHub pull request.

import {
  parseDiff,
  rowsOf,
  linesBetween,
  locationOf,
  snippetOf,
  feedbackPrompt,
  prReviewPayload,
  prReviewBodyOnly,
  isResolved,
  parseArgs,
} from './lib.js'

const PANE = 'linenote'
const SCOPES = [
  { value: 'turn', label: 'Last turn' },
  { value: 'session', label: 'This session' },
  { value: 'uncommitted', label: 'Uncommitted' },
  { value: 'branch', label: 'Branch' },
]

// Repository and snapshots
let root = null // repository root, or null outside git
let gitDir = null
let branch = '' // current branch, or "detached at <sha>"
let sessionSnap = null // tree of the working tree when the session started
let turnSnap = null // tree of the working tree when the last turn started

// What the pane shows
let scope = 'turn'
let target = 'claude' // where comments go: 'claude' or 'pr'
let files = []
let current = null // path of the file whose diff is open
let anchor = null // { path, index } first selected line
let focusEnd = null // index of the other end of the selection
let comments = [] // { id, path, location, snippet, lines, body, sent }
let reviewed = {} // path -> blob hash when it was marked reviewed
let confirmUndo = null // path waiting for a second press to undo
let status = '' // one line under the header
let error = '' // the last git failure, shown in place of the diff
let loading = false
let nextId = 1

// ---------- git helpers (top-level so they may take $) ----------

async function git($, args, env) {
  const init = root ? { cwd: root } : {}
  if (env) init.env = env
  try {
    return await $.process.run(['git', ...args], init)
  } catch (err) {
    return { exitCode: 1, stdout: '', stderr: String(err && err.message ? err.message : err) }
  }
}

async function findRoot($) {
  if (root) return root
  const top = await $.process.run(['git', 'rev-parse', '--show-toplevel']).catch(() => null)
  if (!top || top.exitCode !== 0) return null
  root = top.stdout.trim()
  const gd = await git($, ['rev-parse', '--absolute-git-dir'])
  gitDir = gd.stdout.trim()
  return root
}

// The first line of a failed git call's error, for the pane.
function failure(what, r) {
  const msg = ((r && (r.stderr || r.stdout)) || '').trim().split('\n')[0]
  return what + ' failed' + (msg ? ': ' + msg : ' (exit ' + (r ? r.exitCode : '?') + ')')
}

async function currentBranch($) {
  const b = await git($, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (b.exitCode === 0) return b.stdout.trim()
  const sha = await git($, ['rev-parse', '--short', 'HEAD'])
  return sha.exitCode === 0 ? 'detached at ' + sha.stdout.trim() : 'no commits yet'
}

// Snapshot the whole working tree (tracked and untracked, minus ignored
// files) as a git tree object, without touching the real index.
// Resolves to { tree } or { error }.
async function snapshot($) {
  if (!(await findRoot($))) return { error: 'Not a git repository.' }
  const idx = gitDir + '/linenote.index'
  await $.process.run(['cp', gitDir + '/index', idx], { cwd: root }).catch(() => null)
  const env = { GIT_INDEX_FILE: idx }
  const add = await git($, ['add', '-A'], env)
  if (add.exitCode !== 0) return { error: failure('git add (snapshot)', add) }
  const tree = await git($, ['write-tree'], env)
  if (tree.exitCode !== 0) return { error: failure('git write-tree (snapshot)', tree) }
  return { tree: tree.stdout.trim() }
}

async function baseOf($, which) {
  if (which === 'turn') return turnSnap || sessionSnap || 'HEAD'
  if (which === 'session') return sessionSnap || 'HEAD'
  if (which === 'uncommitted') return 'HEAD'
  // branch: everything since the branch left the default branch
  const head = await git($, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  const def = head.exitCode === 0 ? head.stdout.trim() : 'main'
  const mb = await git($, ['merge-base', 'HEAD', def])
  return mb.exitCode === 0 ? mb.stdout.trim() : 'HEAD'
}

async function blobHash($, path) {
  const r = await git($, ['hash-object', '--', path])
  return r.exitCode === 0 ? r.stdout.trim() : 'missing'
}

async function readFile($, path) {
  try {
    return await $.fs.read(root + '/' + path)
  } catch {
    return null
  }
}

// ---------- refresh ----------

async function refresh($) {
  if (!(await findRoot($))) {
    files = []
    status = 'Not a git repository.'
    $.ui.invalidate('ui.render')
    return
  }
  loading = true
  error = ''
  $.ui.invalidate('ui.render')
  branch = await currentBranch($)
  const snap = await snapshot($)
  const now = snap.tree
  const base = await baseOf($, scope)
  const d = now ? await git($, ['diff', '--no-color', '--no-ext-diff', '-M', base, now]) : null
  if (!now) error = snap.error
  else if (d.exitCode !== 0) error = failure('git diff ' + base.slice(0, 12) + '..' + now.slice(0, 12), d)
  files = !error ? parseDiff(d.stdout) : []
  if (!files.find((f) => f.path === current)) current = files.length ? files[0].path : null
  if (anchor && anchor.path !== current) clearSelection()

  // Reviewed marks clear when the file changes again
  for (const path of Object.keys(reviewed)) {
    if ((await blobHash($, path)) !== reviewed[path]) delete reviewed[path]
  }

  // Comments already sent to Claude disappear once their lines changed
  const kept = []
  for (const c of comments) {
    if (!c.sent || c.kind === 'reply') {
      kept.push(c)
      continue
    }
    const text = await readFile($, c.path)
    const changed = (await blobHash($, c.path)) !== c.hash
    if (!isResolved(c, text, changed)) kept.push(c)
  }
  comments = kept

  loading = false
  status = error ? '' : files.length ? '' : 'No changes in this view.'
  $.ui.invalidate('ui.render')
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
  comments.push({
    id: nextId++,
    path: file.path,
    location: locationOf(file.path, lines),
    snippet: snippetOf(lines),
    lines,
    body: text,
    sent: false,
    hash: await blobHash($, file.path),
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
  const view = await $.process
    .run(['gh', 'pr', 'view', '--json', 'number,headRefOid,url'], { cwd: root })
    .catch(() => null)
  if (!view || view.exitCode !== 0) {
    const msg = 'No pull request found for this branch (needs the GitHub CLI, signed in).'
    $.ui.toast(msg)
    return msg
  }
  const pr = JSON.parse(view.stdout)
  const repo = await $.process
    .run(['gh', 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { cwd: root })
    .catch(() => null)
  if (!repo || repo.exitCode !== 0) {
    $.ui.toast('Could not read the repository name from gh.')
    return 'Could not read the repository name from gh.'
  }
  const endpoint = 'repos/' + repo.stdout.trim() + '/pulls/' + pr.number + '/reviews'
  const post = (payload) =>
    $.process
      .run(['gh', 'api', '-X', 'POST', endpoint, '--input', '-'], { cwd: root, stdin: JSON.stringify(payload) })
      .catch((err) => ({ exitCode: 1, stderr: String(err) }))
  let r = await post(prReviewPayload(pending, pr.headRefOid))
  let how = 'inline'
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
  else reviewed[path] = await blobHash($, path)
  $.ui.invalidate('ui.render')
}

// Put one file back as it was at the start of the current view.
async function undoFile($, path) {
  if (!(await findRoot($))) return 'Not a git repository.'
  const file = files.find((f) => f.path === path)
  const base = await baseOf($, scope)
  const oldPath = file && file.oldPath ? file.oldPath : path
  const existed = (await git($, ['cat-file', '-e', base + ':' + oldPath])).exitCode === 0
  if (existed) {
    const r = await git($, ['restore', '--source=' + base, '--worktree', '--', oldPath])
    if (r.exitCode !== 0) return 'Undo failed: ' + r.stderr.trim()
  }
  if (!existed || oldPath !== path) {
    const r = await $.process.run(['rm', '-f', '--', path], { cwd: root }).catch((err) => ({ exitCode: 1, stderr: String(err) }))
    if (r.exitCode !== 0) return 'Undo failed: ' + (r.stderr || '').trim()
  }
  comments = comments.filter((c) => c.path !== path)
  delete reviewed[path]
  await refresh($)
  return 'Restored ' + path + ' to how it was at the start of "' + SCOPES.find((s) => s.value === scope).label + '".'
}

async function openPane($) {
  await $.ui.open({ id: PANE, title: 'Changes', focus: true, closeOnEscape: true })
  await refresh($)
}

// ---------- drawing ----------

const lineColor = { '+': 'green', '-': 'red', ' ': undefined }

function numberCell(l) {
  const n = l.new != null ? l.new : l.old
  return String(n).padStart(4, ' ')
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    sessionSnap = (await snapshot($)).tree || null
    turnSnap = sessionSnap
    const saved = await $.store.get('target')
    if (saved === 'pr' || saved === 'claude') target = saved
    try {
      await $.command.register({
        name: 'changes',
        description: 'Review changes: open the pane, or submit [--pr], undo <path>, scope <turn|session|uncommitted|branch>',
        argumentHint: '[submit [--pr] | undo <path> | scope <name>]',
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
    if (e.agentId === undefined) {
      const open = await $.ui.panes()
      if (open.some((p) => p.id === PANE)) await refresh($)
    }
    return result
  })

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
    if (sub === 'undo') {
      if (!rest) return { text: 'Usage: /changes undo <path>', isTextDisplayOnly: true }
      await refresh($)
      return { text: await undoFile($, rest), isTextDisplayOnly: true }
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
    return { text: 'Usage: /changes [submit [--pr|--claude] | undo <path> | scope <turn|session|uncommitted|branch> | target <claude|pr>]', isTextDisplayOnly: true }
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
        Text({ dimColor: true, wrap: 'truncate-start', children: [root + '  ·  ' + (branch || '…')] }),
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
          Button({ key: 'refresh', label: 'Refresh', hotkey: 'f', plain: true, onPress: () => refresh($) }),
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
        const tag = f.status === 'added' ? ' (new)' : f.status === 'deleted' ? ' (deleted)' : f.status === 'renamed' ? ' (renamed)' : ''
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
      for (const row of rowsOf(file)) {
        if (row.type === 'hunk') {
          children.push(Text({ color: 'cyan', dimColor: true, wrap: 'truncate-end', children: [row.header] }))
          continue
        }
        if (row.type === 'cut') {
          children.push(Text({ dimColor: true, children: ['… file cut off here; open it in your editor for the rest'] }))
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
          const last = c.lines[c.lines.length - 1]
          if (last && last.kind === row.kind && last.old === row.old && last.new === row.new) {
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
                  Text({ color: 'yellow', wrap: 'wrap', children: ['💬 ' + c.body + (c.sent ? '  (sent, waiting for a change)' : '')] }),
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
