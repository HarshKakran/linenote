# linenote

Review what Claude changed and comment on single lines, the way the VS Code Agents window and the Claude Desktop Code tab let you. linenote is a Claude Code mod. It works in the terminal, in the Claude Desktop Code tab, and in the VS Code extension.

- **Changes pane** (`/changes`): the files Claude changed, with their diffs. Pick the scope: last turn, this session, uncommitted, or the whole branch.
- **Line comments**: select one line or a range in the diff and leave a comment. Comments collect until you submit them all at once.
- **Send to Claude or to the PR**: comments go to Claude by default, as one prompt. Switch the target to send them as a GitHub pull request review instead, with each comment on its line.
- **Reviewed marks**: mark a file as reviewed. The mark clears itself if the file changes again.
- **Per-file undo**: put one file back to how it was at the start of the scope, leaving the rest of Claude's work alone.
- **Comments on Claude's replies**: quote part of a reply and comment on it, like the line comments in Claude Desktop.

Lint and test checks are left out on purpose. Most repos already run them from CLAUDE.md or a pre-commit hook.

## Install

In Claude Code:

```
/plugin marketplace add HarshKakran/linenote
/plugin install linenote@linenote
```

The repo is private, so the device needs GitHub access to it (for example, `gh auth login`). To try a local copy without installing, run `claude --plugin-dir plugins/linenote`.

Sending to a pull request needs the `gh` CLI, signed in, on a branch that has an open PR.

## Use

### Changes pane

Run `/changes` to open the pane. The terminal needs fullscreen mode for panes. The top line names the repository (`host:path` in remote mode) and branch being shown. If a git call fails, the pane shows its error instead of the diff.

The pane refreshes when a turn ends and shortly after each Edit, Write, NotebookEdit or Bash call. Press `f` or run `/changes refresh` to refresh it yourself.

| Key | Does |
| --- | --- |
| click a line, then another | select a range of lines |
| type in the box under the selection | write the comment, Enter adds it |
| `c` | clear the selection |
| `r` | mark the open file reviewed (or unmark it) |
| `u` twice | undo the open file |
| `t` | switch the target between Claude and the PR |
| `f` | refresh |
| `m` | show the rest of a long diff (past 600 lines) |
| `s` | submit every pending comment |

Commands do the same from the prompt:

```
/changes                       open the pane
/changes refresh               refresh it now
/changes submit                send pending comments to the current target
/changes submit --pr           send them as a PR review
/changes submit --claude       send them to Claude
/changes target pr|claude      set the default target (remembered)
/changes scope turn|session|uncommitted|branch
/changes undo <path> [--yes]   undo one file (asks first unless --yes)
```

Comments follow their lines when the file changes elsewhere, the way PR comments do. Once a line a comment is on changes, a comment that was sent to Claude disappears, and a pending one is marked outdated and listed under the diff.

Undo writes the file's current content to git's object database before restoring it. The message gives the `git cat-file -p <blob> > <path>` command that brings it back.

### Settings

Set these in `/config` under linenote, or in settings.json under `pluginConfigs.linenote.options`:

| Option | Default | Does |
| --- | --- | --- |
| `remoteHost` | empty | Run every git call through `ssh <host>`, to review work on a dev VM. The ssh login must work without a prompt (`BatchMode`). |
| `remoteRoot` | empty | The repository's path on that host, such as `~/src/app`. Needed with `remoteHost`. |
| `sshMultiplex` | on | Share one ssh connection between calls (`ControlMaster`, socket in `~/.ssh`). |
| `refreshAfterEdits` | on | Refresh after editing tool calls, not only when the turn ends. |
| `defaultBranch` | empty | What the Branch view diffs against. Empty: `origin/HEAD`, then `origin/main`, `origin/master`, `main`, `master`. |

### Comments on Claude's replies

- **Terminal**: in fullscreen mode, select part of a reply with the mouse. Then run `/comment <your comment>` to add it to the pending comments, or `/comment` alone to put the quote in your prompt.
- **Claude Desktop**: select text in a reply, right-click, and choose **Comment on selection**.
- **VS Code extension**: not verified. If selection is not available there, `/comment` says so.

Reply comments always go to Claude, since they are not about lines in the PR.

## How it works

Each turn start takes a snapshot of the working tree as a git tree object. It copies your index to a temporary file, stages into the copy only the paths `git status` reports as changed, writes the tree, and deletes the copy. Your own index and stash are never touched. `git status` uses the fsmonitor and untracked cache where they are set up, so this stays fast in large repositories. The pane diffs against that snapshot (last turn), the first one (session), `HEAD` (uncommitted) or the merge base with the default branch (branch). Undo restores a file from the same base.

Nothing is copied from Claude Code's built-in `/diff` panel; linenote is written from scratch.

## Develop

```
npm test           # unit tests, plus register.js run against temporary git repos
npm run validate   # claude plugin validate
```

The mod is `plugins/linenote/hooks/register.js`. Pure helpers that don't call the mods API are in `lib.js`, so they can be tested with plain Node.

See [docs/cli-guide.md](docs/cli-guide.md) for how to use the Agents-window features Claude Code already has in the terminal.
