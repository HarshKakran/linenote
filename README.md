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

Run `/changes` to open the pane. The terminal needs fullscreen mode for panes.

| Key | Does |
| --- | --- |
| click a line, then another | select a range of lines |
| type in the box under the selection | write the comment, Enter adds it |
| `c` | clear the selection |
| `r` | mark the open file reviewed (or unmark it) |
| `u` twice | undo the open file |
| `t` | switch the target between Claude and the PR |
| `f` | refresh |
| `s` | submit every pending comment |

Commands do the same from the prompt:

```
/changes                       open the pane
/changes submit                send pending comments to the current target
/changes submit --pr           send them as a PR review
/changes submit --claude       send them to Claude
/changes target pr|claude      set the default target (remembered)
/changes scope turn|session|uncommitted|branch
/changes undo <path>           undo one file
```

Comments that were sent to Claude disappear once the lines they were on change, so you can see what is still open.

### Comments on Claude's replies

- **Terminal**: in fullscreen mode, select part of a reply with the mouse. Then run `/comment <your comment>` to add it to the pending comments, or `/comment` alone to put the quote in your prompt.
- **Claude Desktop**: select text in a reply, right-click, and choose **Comment on selection**.
- **VS Code extension**: not verified. If selection is not available there, `/comment` says so.

Reply comments always go to Claude, since they are not about lines in the PR.

## How it works

Each turn start takes a snapshot of the working tree as a git tree object, using a separate index file, so your own index and stash are never touched. The pane diffs against that snapshot (last turn), the first one (session), `HEAD` (uncommitted) or the merge base with the default branch (branch). Undo restores a file from the same base.

Nothing is copied from Claude Code's built-in `/diff` panel; linenote is written from scratch.

## Develop

```
npm test           # unit tests for the pure helpers
npm run validate   # claude plugin validate
```

The mod is `plugins/linenote/hooks/register.js`. Pure helpers that don't call the mods API are in `lib.js`, so they can be tested with plain Node.

See [docs/cli-guide.md](docs/cli-guide.md) for how to use the Agents-window features Claude Code already has in the terminal.
