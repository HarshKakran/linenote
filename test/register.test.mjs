// Drives register.js against real git repositories with a stand-in for the
// mods API, so the snapshot, refresh, anchoring and undo paths run for real.
// Remote mode goes through a fake `ssh` that runs the command locally.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, chmodSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MOD = new URL('../plugins/linenote/hooks/register.js', import.meta.url).href

function repo(branch = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'linenote-'))
  const g = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' })
  g('init', '-q', '-b', branch)
  g('config', 'user.email', 't@example.com')
  g('config', 'user.name', 't')
  writeFileSync(join(dir, 'a.txt'), lines(1, 10))
  g('add', '.')
  g('commit', '-qm', 'init')
  return { dir, g }
}

function lines(from, to, edit = {}) {
  const out = []
  for (let i = from; i <= to; i++) out.push(edit[i] != null ? edit[i] : 'line ' + i)
  return out.join('\n') + '\n'
}

// A fake ssh on PATH: runs its last argument with sh, here
const bin = mkdtempSync(join(tmpdir(), 'linenote-bin-'))
writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nfor last; do :; done\nexec sh -c "$last"\n')
chmodSync(join(bin, 'ssh'), 0o755)

function fakeApi(cwd, answers = []) {
  const state = { toasts: [], logs: [], store: {} }
  const $ = {
    process: {
      run: (argv, init = {}) =>
        new Promise((resolve, reject) => {
          const p = spawn(argv[0], argv.slice(1), {
            cwd: init.cwd || cwd,
            env: { ...process.env, PATH: bin + ':' + process.env.PATH, ...(init.env || {}) },
          })
          let stdout = ''
          let stderr = ''
          p.stdout.on('data', (d) => (stdout += d))
          p.stderr.on('data', (d) => (stderr += d))
          p.on('error', reject)
          p.on('close', (code) => resolve({ exitCode: code, stdout, stderr }))
          p.stdin.end(init.stdin || '')
        }),
    },
    ui: {
      invalidate() {},
      panes: async () => [{ id: 'linenote' }],
      open: async () => ({ isPlaced: true }),
      toast: (t) => state.toasts.push(t),
      log: (t) => state.logs.push(t),
      ask: async () => {
        if (!answers.length) throw new Error('dismissed')
        return answers.shift()
      },
      resolve: () => elements,
    },
    clock: {
      after: (ms, fn) => {
        const t = setTimeout(fn, ms)
        return { cancel: () => clearTimeout(t) }
      },
    },
    store: { get: async (k) => state.store[k], set: async (k, v) => (state.store[k] = v) },
    command: { register: async () => {} },
    prompt: { submit: async () => {}, fill: async () => {} },
  }
  return { $, state }
}

// Elements as plain objects, so a test can read and press them
const el = (type) => (props) => ({ type, ...props })
const elements = { Box: el('Box'), Text: el('Text'), Button: el('Button'), Input: el('Input'), Select: el('Select') }

function walk(node, out = []) {
  if (node && typeof node === 'object') {
    out.push(node)
    for (const c of node.children || []) walk(c, out)
  }
  return out
}
const texts = (tree) => walk(tree).filter((n) => n.type === 'Text').map((n) => n.children.join(''))
const byKey = (tree, key) => walk(tree).find((n) => n.key === key)

async function load(cwd, options, answers) {
  const mod = await import(MOD + '?' + Math.random())
  const hooks = []
  const on = (event, matcher, hook) => {
    if (typeof matcher === 'function') [hook, matcher] = [matcher, {}]
    hooks.push({ event, matcher, hook })
    return { catch: () => {} }
  }
  mod.register(on, options)
  const { $, state } = fakeApi(cwd, answers)
  const fire = (event, e, match = () => true) => {
    const h = hooks.find((x) => x.event === event && match(x.matcher))
    return h.hook($, e, async () => ({}))
  }
  const api = {
    state,
    start: () => fire('session.start', {}),
    turnStart: () => fire('turn.start', {}),
    tool: (tool) => fire('tool.call', { tool }),
    cmd: (args) => fire('command.run', { args }, (m) => m.command === 'changes'),
    render: () => fire('ui.render', { requestId: 'linenote' }, (m) => m.component === 'Pane'),
  }
  return api
}

const settle = () => new Promise((r) => setTimeout(r, 1200))

test('header names the repository and branch; git errors are shown, not "No changes"', async () => {
  const { dir } = repo('trunk')
  const m = await load(dir, {})
  await m.start()
  await m.cmd('scope uncommitted')
  let t = texts(await m.render())
  assert.ok(t.some((x) => x.includes(dir) && x.includes('trunk')), t.join('\n'))
  assert.ok(t.includes('No changes in this view.'))

  // No origin/HEAD, no main or master: the Branch view says why
  await m.cmd('scope branch')
  t = texts(await m.render())
  assert.ok(t.some((x) => x.startsWith('Could not find the default branch')), t.join('\n'))
  assert.ok(!t.includes('No changes in this view.'))
})

test('snapshot, comment anchoring, temp index cleanup, undo', async () => {
  const { dir } = repo()
  const m = await load(dir, {}, ['Keep it'])
  await m.start()
  await m.turnStart()
  writeFileSync(join(dir, 'a.txt'), lines(1, 10, { 5: 'five' }))
  writeFileSync(join(dir, 'new file.txt'), 'hi\n')
  await m.cmd('refresh')
  let tree = await m.render()
  assert.ok(byKey(tree, 'file:a.txt') && byKey(tree, 'file:new file.txt'))

  // Comment on the added line "five" (row index 3: ' 2',' 3',' 4','+five' after '-line 5')
  const rows = walk(tree).filter((n) => n.key && n.key.startsWith('line:'))
  const plus = rows.find((n) => texts(n).some((x) => x.includes('+ five')))
  plus.onPress()
  tree = await m.render()
  await byKey(tree, 'comment').onSubmit('why five?')
  tree = await m.render()
  assert.ok(texts(tree).some((x) => x.includes('💬 why five?')))

  // Two lines added above: the comment follows its line to 7
  writeFileSync(join(dir, 'a.txt'), 'top1\ntop2\n' + lines(1, 10, { 5: 'five' }))
  m.tool('Edit')
  await settle()
  tree = await m.render()
  const at = walk(tree).findIndex((n) => n.type === 'Text' && n.children.join('').includes('💬 why five?'))
  const before = walk(tree).slice(0, at).filter((n) => n.key && n.key.startsWith('line:')).pop()
  assert.match(texts(before)[0], /^ {3}7 \+ five/)

  // A different "five" elsewhere doesn't keep it alive; changing its line makes it outdated
  writeFileSync(join(dir, 'a.txt'), 'five\n' + lines(1, 10, { 5: 'FIVE' }))
  await m.cmd('refresh')
  tree = await m.render()
  assert.ok(texts(tree).some((x) => x.includes('why five?') && x.includes('outdated')), texts(tree).join('\n'))

  // No temporary index left behind
  assert.deepEqual(readdirSync(join(dir, '.git')).filter((f) => f.includes('linenote')), [])

  // Undo asks first; "Keep it" cancels
  let r = await m.cmd('undo a.txt')
  assert.match(r.text, /cancelled/)
  r = await m.cmd('undo not-changed.txt --yes')
  assert.match(r.text, /nothing to undo/)
  r = await m.cmd('undo a.txt --yes')
  assert.match(r.text, /Restored a\.txt.*git cat-file -p [0-9a-f]{40}/)
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), lines(1, 10))
  r = await m.cmd('undo new file.txt --yes')
  assert.match(r.text, /Restored/)
  assert.ok(!existsSync(join(dir, 'new file.txt')))
})

test('remote mode runs git through ssh in remoteRoot', async () => {
  const { dir } = repo()
  const elsewhere = mkdtempSync(join(tmpdir(), 'linenote-cwd-'))
  mkdirSync(join(elsewhere, 'x'))
  const m = await load(elsewhere, { remoteHost: 'dev', remoteRoot: dir, sshMultiplex: false })
  await m.start()
  writeFileSync(join(dir, 'a.txt'), lines(1, 10, { 2: 'two' }))
  await m.cmd('scope session')
  const t = texts(await m.render())
  assert.ok(t.some((x) => x.startsWith('dev:' + dir) && x.includes('main')), t.join('\n'))
  assert.ok(t.some((x) => x.includes('a.txt')))

  const bad = await load(elsewhere, { remoteHost: 'dev' })
  await bad.cmd('refresh')
  assert.ok(texts(await bad.render()).some((x) => x.includes('needs remoteRoot')))
})
