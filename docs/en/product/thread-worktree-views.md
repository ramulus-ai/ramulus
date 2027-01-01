# Threads and Worktrees

[简体中文](../../zh-CN/product/thread-worktree-views.md) · [Work model](work-model.md) · [Documentation](../index.md)

**Find the same conversations in two ways.** Someone who remembers the last discussion can look for its title. Someone who remembers where the changes live can browse the checkout. Switching changes the list and keeps the same open tabs, composer, execution directory and permissions.

Select the list heading to choose **Threads** or **Worktrees**. The heading names the view. The row above it filters by status. Tablets and desktops show a menu and phones open a bottom sheet. You can also search General settings for “Workbench view” or choose a view in the command palette.

**Threads is the default.** Each device remembers your choice within its app or browser profile. Windows sharing that profile use the same view, even as you resize them. You can keep Worktrees on a computer and Threads on a tablet connected to the same Host.

With window settings control enabled, use `ramulus settings get general.workbenchView --target <id>` to check the preference. Choose `threads` or `worktrees`, or reset to `default` (Threads). The older `general.mobileWorkbenchView` key reads and changes the same view.

## Walk through one project

Start “Plan the back gesture” in `main` and have the Agent create `fix/swipe`. Start “Fix swipe back” and “Cover landscape” in the new worktree. Both views show the same four conversations.

```text
Threads                                  Worktrees
Orbit                                    Orbit
  Fix swipe back         Needs you          main
  Cover landscape        Running              Prepare release notes
  Plan the back gesture  12 min               fix/swipe
  Prepare release notes  Yesterday              Fix swipe back
                                                Cover landscape
                                                Plan the back gesture
```

1. In Threads, “Plan the back gesture” shows `fix/swipe` beneath its title. The label matches the conversation’s place in Worktrees. If several worktrees qualify, the newest worktree explicitly linked to the conversation takes priority, followed by the newest worktree the conversation created.
2. On a computer or tablet, click the workspace name in the top bar to find the project in Threads or the execution workspace in Worktrees. The current view stays selected.
3. The top bar still shows where the conversation runs, in this case `main`. A new thread from this conversation inherits the execution location. Use the plus on a worktree row to specify a different location.
4. To continue in a different folder with context, use the existing transfer wizard and confirm the source, target and file handling. Changing views never creates a worktree, transfers a conversation or changes permissions. Archiving a conversation and removing a worktree also have separate controls.

## Finding your work

| Surface | Threads | Worktrees |
| --- | --- | --- |
| Project | See top-level conversations with their branch labels directly under the project. | Expand folders and nested worktrees to find the same conversations. Empty folders remain visible. |
| Project count | Visible top-level conversations. | Visible workspaces, including empty ones. |
| Project plus | Start a thread, or add a workspace to an empty project. | Add a workspace to this project. |
| Default order | Most recently active first. Subtasks and tools start collapsed. | Newest Agents first in each directory. Subtasks and tools start expanded. |
| Manual order | Move a conversation within its project, even across branch labels. | Move it within its directory. |

The plus beside the list heading creates a project or opens a folder. Both views also let you add a workspace from the project menu.

In **Threads**, the project plus and **Start a new thread** open a draft in the current execution directory if it belongs to that project and is available. Otherwise the draft uses an available primary checkout, then the first available workspace. You can change the directory above the message box before sending.

For a Threads project spanning multiple Hosts, you may need to choose a directory. In **Worktrees**, use **New Agent** to start a draft or the plus beside a folder to target that directory. The project menu includes worktree auto-discovery settings.

Both lists keep pinned conversations first and share the project order. Each view remembers its own sort, manual conversation order and expanded rows. On desktop, drag a row or press Alt + ↑ or ↓. On touch tablets, hold the row and choose a move action. Reordering is available without a filter, among siblings with the same pinned and archive status. It leaves execution directories unchanged.

In Threads, **Collapse all projects** hides conversations under their project headings and folds the Host sessions group. Click again to restore the previous expansion state. The reading pane stays open. If you manually closed every group, the same button opens them without expanding subtasks. A new filter reveals matches. You can fold those results separately. Clearing the filter restores the previous list.

The views share search, status filters and archive visibility. When multiple Hosts are enabled, the heading menu also lets you group either view by project or Host. Each list keeps its own group expansion and scroll position. If filters hide the current conversation, choose “Clear filters and reveal”. On desktops and tablets, both views use the same tab strip for conversations, drafts, files and tools. Switching views preserves the tab order, selection and splits.

## Quick actions

In either view, hover over a top-level conversation or focus the row with the keyboard to reveal **Archive** and **More**. On touch tablets, Threads keeps both buttons visible. In Worktrees, open the Agent actions menu to archive a conversation. On a phone, swipe a card left to reveal Pin and Archive. The conversation header also has an Archive button next to More.

Right-click or hold a conversation to act on it without switching away from the current thread. With a row focused, press `Shift+F10`. Click a tab to switch conversations, drag it to reorder it or move it to a split, and use its close button to close only that tab. Right-click or hold a tab for more actions.

Archiving stops active work. Undo brings the conversation back, but does not restart a stopped run. With archived conversations visible, the same button becomes **Restore**.

## Browse worktrees on a phone

With all workspaces in scope, Worktrees groups conversations by project and checkout. Tap a project or branch to fold or expand it. The plus button beside a directory starts a draft there, including in an empty directory. Hold the project or branch name for its actions, or tap the menu beside the directory to manage the workspace. Long press, swipe actions, approvals and subagents remain available inside each group.

Use the top left selector to narrow the list to a single workspace. Its details appear once. A linked conversation opens in its execution directory. For example, after reading “Plan the back gesture” running in `main`, go back to the selected `fix/swipe` list. Switching views preserves the workspace scope and status filter. Filtering expands matching branches. Returning to All restores your folds.

## First use and resizing

On tablets and desktops, the Navigation step highlights two choices. **Threads · Easy to start** puts recent conversations first. **Worktrees · Advanced** groups conversations by project and Git branch for parallel work. Both cards share one example. The highlighted conversation changes position while the unfinished reply stays in place. Arrow keys change the preview. The rail presets below work independently.

On a phone, choose the view on the Ready screen without an extra step. The primary Ready button saves the choice on this device. Threads can start a conversation. Worktrees opens the worktree list. A repeat tour returns to the workbench. Skipping or pressing Escape keeps your previous preference.

The existing [shell tiers](../../../packages/workbench-ui/src/shell/context.ts) control docking on desktops and landscape tablets. The portrait tablet sheet stays open while switching views and expanding folders. Selecting a conversation dismisses it. Resizing keeps your chosen view and current conversation. Narrowing on the Navigation step shows the phone Ready screen and keeps the same pending choice across resizes.

## Data and state

The [sidebar](../../../packages/workbench-ui/src/workbench/Sidebar.tsx) uses one visible Agent index. Execution uses `agent.workspaceId`. Tree placement uses [sidebarAgentWorktrees](../../../packages/workbench-ui/src/workbench/model/agent-ownership.ts). The [view preference](../../../packages/workbench-ui/src/state/workbench-view.ts) is stored in the local client profile and excluded from Host sync. [Stage](../../../packages/workbench-ui/src/shell/Stage.tsx) keeps panes and editors mounted with existing conversation, tab and draft keys.
