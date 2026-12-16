# Agents-window features already in the Claude Code CLI

How to get VS Code Agents-window style work done with the plain `claude` terminal app, using only built-in features. Checked against the Claude Code docs on 2026-12-16. Some features are research previews and may change.

## Before you start

| Step | Command |
| --- | --- |
| Turn on the fullscreen renderer (needed for the `/diff` side panel, plan sidebar, `/focus`, file viewer) | `/tui fullscreen` (back with `/tui default`) |
| Make the terminal at least 110 columns wide | The diff panel opens by itself at 144+ columns |
| Work in a git repository | Needed for `/diff`, worktrees, and `/rewind` of code |

## Sessions screen (Agents window sessions list)

| What | How |
| --- | --- |
| Open the sessions screen | `claude agents` (only one project: `claude agents --cwd ~/projects/app`) |
| Make plain `claude` open it | set `"defaultToAgentsView": true` in `~/.claude/settings.json` |
| Groups | Pinned, Ready for review, Needs input, Working, Completed; `Ctrl+S` groups by directory instead |
| Start a new session | type a prompt at the bottom and press `Enter`; `@<repo>` picks a folder; `! <cmd>` runs a shell job |
| Start one from your shell | `claude --bg "fix the flaky login test" --name login-fix` |
| Send the current session to the background | `/bg`, or `←` on an empty prompt |
| Peek and reply without opening | `Space` to peek, type a reply, `Enter`; `!` prefix sends a shell command |
| Open a session fully | `Enter` or `→`; come back with `←` on an empty prompt, `/exit`, or `Ctrl+Z` (the session keeps running) |
| Pin, rename, find | `Ctrl+T`, `Ctrl+R`, `Ctrl+F` |
| Stop / delete | `Ctrl+X`, press again within 2 seconds to delete it and its worktree |
| All keys | `?` |

Each row shows the session's pull request number with its check status (yellow waiting or failing, green passing, purple merged).

## Isolation with worktrees

| What | How |
| --- | --- |
| Start a session in its own worktree | `claude --worktree feature-auth` (or `-w`); lands in `.claude/worktrees/feature-auth` on branch `worktree-feature-auth` |
| Start a session from a pull request | `claude --worktree "#1234"` or pass the PR URL |
| Ask mid-session | "work in a worktree" |
| Background sessions | move into their own worktree automatically before editing |
| Branch from your current work instead of `main` | `"worktree": { "baseRef": "head" }` in settings |
| Copy `.env` and other ignored files in | list them in a `.worktreeinclude` file at the repo root |
| Resume a kept worktree | `claude --worktree <name> --resume <session-id>` |
| Subagents in their own worktree | add `isolation: worktree` to the agent's frontmatter |

Add `.claude/worktrees/` to `.gitignore`.

## Changes panel (Agents window Changes view)

| What | How |
| --- | --- |
| Open or close the live diff beside the chat | `/diff` (fullscreen) |
| Switch what it compares | `Ctrl+X B` cycles: this session, uncommitted, whole branch vs default branch |
| See one turn's edits | click the `source` picker, choose `T1`, `T2`, … ; `Current` goes back |
| Ask Claude about a file's changes | click `ask` beside the file name; that diff rides on your next prompt |
| Jump to a file | click its row; scroll the file list with `Alt+Up` / `Alt+Down` |
| Classic renderer | `/diff` opens a dialog: `↑↓` pick a file, `Enter` open, `Tab` to the source picker or `ask`, `Esc` back |
| View any file beside the chat | `Cmd`-click (macOS) or `Ctrl`-click a file path |

Not built in yet: comments on individual lines, and marking files as reviewed. That is what this repo's plugin adds.

## Review and ship

| What | How |
| --- | --- |
| Code review of your changes | `/code-review` (alias `/review`); levels `low` to `max`; `--fix` applies findings; `--comment` posts them on the PR |
| Deep multi-agent review in the cloud | `/ultrareview [PR or branch]` |
| Commit, push, open a PR | ask Claude ("commit this and open a PR") |

## Plan before acting

| What | How |
| --- | --- |
| Plan first | `/plan <task>`, or `Shift+Tab` until the mode shows plan |
| Comment on the plan | in fullscreen, `/plan` opens the plan in a sidebar where you can comment |
| Approve the plan | `Shift+Tab` at the approval prompt |

## Autonomy and permissions (Autopilot)

| What | How |
| --- | --- |
| Cycle modes | `Shift+Tab`: Manual → Accept edits → Plan → Bypass → Auto (where available) |
| Auto mode | a second model reviews each action instead of asking you |
| Manage allow / ask / deny rules | `/permissions` |
| Sandbox shell commands | `/sandbox` |
| Add a note when you answer a permission prompt | `Tab` on Yes or No |

## Checkpoints and undo

| What | How |
| --- | --- |
| Rewind code and/or conversation | `Esc` `Esc` on an empty prompt, or `/rewind` (aliases `/checkpoint`, `/undo`) |
| Try another direction, keep the original | `/branch [name]`; return with `/resume` |
| Copy the conversation into a new background session | `/fork [prompt]` |

Rewind covers Claude's file edits, not changes made by shell commands.

## Steering, tasks, and side chats

| What | How |
| --- | --- |
| Interrupt and redirect | `Esc` (work so far is kept) |
| Queue a message | type while Claude works; it sends next |
| Claude's to-do list | `Ctrl+T` |
| Background a running command or agent | `Ctrl+B` (twice in tmux) |
| See and stop background work | `/tasks` |
| Side question | `/btw <question>`; `f` forks it into a subagent with tools |
| Quieter transcript | `/focus` |
| Search the transcript | `Ctrl+O` then `/` |

## Customizations panel

| What | How |
| --- | --- |
| Plugins and mods | `/plugin` |
| MCP servers | `/mcp` |
| Hooks | `/hooks` |
| Subagents | ask Claude, or edit `.claude/agents/` |
| Project instructions and memory | `/init`, `/memory` |
| Model and effort | `/model` (left/right arrows for effort) |
| Settings | `/config` |

## Automations and browser

| What | How |
| --- | --- |
| Repeat a prompt on an interval | `/loop [interval] [prompt]` |
| Large change split across parallel agents | `/batch <instruction>` |
| Browser preview and testing | start with `claude --chrome`; settings in `/chrome` |

## Sources

- https://code.claude.com/docs/en/agent-view
- https://code.claude.com/docs/en/worktrees
- https://code.claude.com/docs/en/interactive-mode
- https://code.claude.com/docs/en/fullscreen
- https://code.claude.com/docs/en/commands
- https://code.claude.com/docs/en/checkpointing
