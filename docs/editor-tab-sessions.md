# Editor Tab Sessions

EverCline can run in editor tabs as well as in the sidebar. Each tab is its own session, so you can run several tasks at the same time in one VS Code window.

## Status

This feature is in development and is not committed yet.

- The code passes the type check, the unit suite, the webview tests, and the extension build.
- It has not been run in a live VS Code window yet. Everything below describes how the code is written to behave, not behaviour that has been observed.
- Items under [Current limitations](#current-limitations) are known gaps.

## Opening a tab

There are three ways to open a tab:

- Click the **Open in New Tab** button in the EverCline sidebar title bar.
- Run **EverCline: Open in New Tab** from the Command Palette.
- Run **EverCline: Open in New Tab in Folder...** from the Command Palette to open a tab that works in a folder you pick (see [Working directory](#working-directory)).

The tab opens in the active editor group with the title "EverCline", or "EverCline: <folder name>" for a tab opened on a folder. You can open as many as you need and move, split, or drag them into another window like any editor tab.

Tabs borrow shared services such as MCP servers and sign-in from the sidebar session. That session is created when the extension activates, so the sidebar does not need to be visible.

## Working in a tab

A tab shows the same chat interface as the sidebar. Start a task there as you normally would.

The tab's title bar has three buttons that act on that tab only:

| Button | Action |
|---|---|
| **New Task** | Clears the tab's current task and starts a new one |
| **History** | Opens task history in the tab |
| **Settings** | Opens settings in the tab |

The same three commands appear in the Command Palette while a tab is focused. The buttons in the sidebar title bar keep acting on the sidebar.

A tab keeps running while it is hidden behind other editors.

## What each tab has to itself

- **Task and conversation.** Each tab runs its own task. Output from one session is sent only to that session.
- **Plan/Act mode.** Switching mode in a tab does not change the sidebar or other tabs.
- **Model settings.** A tab starts with the sidebar's model and keeps its own model settings from then on (see below).
- **Working directory, if you give it one.** A tab opened on a folder runs its tasks there (see [Working directory](#working-directory)).

## What is shared

- **MCP servers.** All sessions use the same server connections.
- **Account and sign-in.** Signing in or out applies to every session.
- **Global settings.** Anything other than the mode and the tab's model settings is global.
- **Model lists and task history.**
- **The workspace, by default.** The sidebar and every tab that was not opened on a folder work in the window's workspace, with the same files and checkpoints.

## Working directory

The sidebar always works in the window's workspace. A tab does too, unless you open it with **EverCline: Open in New Tab in Folder...**. That command asks for a folder, and the tab's tasks then run in that folder. The folder can be outside the workspace. It is fixed for as long as the tab exists.

In a tab opened on a folder, these use the tab's folder:

- **The task.** The folder is the working directory the model is told about and the one given to the command runner and the file tools. Relative paths resolve against it.
- **File edits.** Edited and created files, the list of new problems after an edit, and the watch for files you change yourself.
- **Auto-approve.** Files inside the folder count as local files, not external ones.
- **Rules and workflows.** They are read from the folder. The tab keeps its own on/off toggles for rules, workflows and skills, so it does not change the workspace's toggles.
- **The chat view.** File links and `@` mentions open files in the folder. File search and commit search look in the folder. A new workspace rule is created in the folder. A file dropped into the chat is added with its path relative to the folder.
- **Editor commands.** When "Add to EverCline", "Fix", "Explain" or "Improve" sends a selection to the tab, the file path and its problems are written relative to the folder.
- **Tool messages.** A file in the folder is not marked as outside the workspace.
- **The worktrees view.** It lists and manages the worktrees of the repository in the folder, whatever is open in the window. Switching to a worktree still opens it in the window.
- **The changes view.** Files are labelled by their path in the folder.
- **Claude Code.** With the Claude Code provider, the Claude Code process is started in the folder.
- **History.** Tasks record the folder they ran in, and the "current workspace" filter in the tab's History shows tasks from that folder.

These still use the window's workspace in every tab:

- **Project config.** `.evercline/project.json` is read from the workspace, not from the tab's folder.
- **Hooks.** Hooks are loaded from the workspace and run there. The hooks settings in a tab also list, create, delete and toggle the workspace's hooks.

This behaviour is covered by unit tests but has not been tried in a live window yet.

## Which model a tab uses

When a tab opens, it takes a copy of the model settings the sidebar has at that moment: the provider, the model, and the settings that go with them, such as reasoning effort, region and base URLs. If `.evercline/project.json` pins a model, the copy holds the pinned values.

From then on the copy belongs to the tab:

- Changing the model in the sidebar or in another tab does not change the model of a tab that is already open. This also applies to a tab whose model you never changed.
- Editing the model in `.evercline/project.json` does not change the model of a tab that is already open.
- A tab opened later starts with the sidebar's model as it is then.

A tab can use any model, including when `.evercline/project.json` pins one. The sidebar cannot override a pin.

Remote (organization) config still outranks a tab's own settings. A model set by remote config cannot be changed from a tab, and a change to it reaches open tabs.

### Changing the model in a tab

Open the tab's settings (the **Settings** button in the tab's title bar, or the model name under the chat input) and pick a provider or model as usual. The change applies to that tab only. The sidebar and other tabs keep their model.

The top of the API Configuration section in a tab says **"This tab has its own model settings."** and shows a **Use the sidebar's model** button.

### Taking the sidebar's model again

Click **Use the sidebar's model** in the tab's API Configuration section. The tab replaces its model settings with a new copy of the sidebar's current ones (the project config or global model). If a task is running in the tab, its next request uses that model. The tab's Plan/Act mode is not changed.

This is a one-time copy. Later model changes in the sidebar still do not reach the tab.

### What is not per tab

- **API keys and other secrets.** A key entered in a tab is saved for every session.
- **"Use different models for Plan and Act modes".** This checkbox is a global setting, in a tab as well.

This behaviour is covered by unit tests but has not been tried in a live tab yet.

## After a window reload

VS Code keeps EverCline tabs open across a window reload, and each tab gets its session back:

- **Mode and model.** The tab's Plan/Act mode and model settings are restored. The tab comes back with its own model even if the sidebar's model was changed in the meantime.
- **Task.** The task that was open in the tab is reopened from History. A task that was running comes back stopped, so click **Resume** to continue it.
- **Folder.** A tab opened on a folder comes back in that folder.

If the task is no longer in History, the tab comes back empty with its mode and model. If a tab has nothing saved to restore from, it starts as a new session. If the tab's folder no longer exists, or the folder that was saved for it is not a path that can be restored (it is not an absolute path, for example), a warning is shown and the tab comes back in the workspace without its previous task. It keeps its mode and model, and its title goes back to "EverCline".

What a tab needs for this is saved with the tab itself by VS Code, not in EverCline's settings files. It holds the tab's mode, model settings, the id of its task, and the path of its folder if it has one. API keys are not part of it. Closing the tab discards it.

A tab that was saved by an earlier build, which stored only the model settings that differed from the sidebar's, takes the missing settings from the sidebar once when it is restored. After that it keeps its own.

This behaviour is covered by unit tests but has not been tried in a live window yet.

## Closing a tab

Closing a tab ends its session:

- The tab's running task is stopped. The conversation saved so far stays in History.
- The tab's mode and model settings are discarded.
- The sidebar and other tabs are not affected, and shared services such as MCP servers keep running.

## Current limitations

- **A task does not keep running through a window reload.** It is reopened stopped and has to be resumed.
- **Nothing in the chat view marks that a tab's model differs from the sidebar's.** The notice is only in settings.
- **A tab's model settings last only as long as the tab.** They survive a window reload and are discarded when the tab is closed.
- **A tab's Plan/Act mode follows the sidebar's until you switch mode in the tab.** Only the model settings are copied when the tab opens.
- **Turning off "Use different models for Plan and Act modes" from a tab** copies the current mode's model to the other mode in that tab only. The global Plan and Act models are not synced. Change this setting from the sidebar.
- **A tab's folder cannot be changed.** Open another tab to work in a different folder. There is no button for this yet, only the Command Palette command.
- **A folder tab still uses the workspace's project config and hooks** (see [Working directory](#working-directory)).
- **A file from outside a folder tab's folder cannot be dropped into its chat.** This includes files in the window's workspace. The file is not added, and the error is only written to the log. Type the absolute path instead. See [Backlog](#backlog).
- **Rule, workflow and skill toggles of a folder tab are not saved.** They are reset when the window reloads or the tab is closed.
- **Not checked for a folder tab:** checkpoints and the skills list in settings. From reading the code, checkpoints follow the tab's folder, and are refused for the home, Desktop, Documents and Downloads folders as they are for a workspace.
- **Explanation comments in the changes view of a folder tab are not confirmed.** The view is now given each file's path in the folder, which is the path comments are attached to, but this has only been checked in unit tests.
- **Reopening a task from History runs it in the current session's folder**, which may not be the folder it was started in.
- **Two sessions in the same folder can edit the same files.** Nothing stops concurrent tasks from overwriting each other's changes, and they share checkpoints. Give concurrent tasks separate folders or separate areas of the codebase.

## Backlog

Possible improvements. None of these are scheduled.

- **Accept files dropped from the window's workspace into a folder tab.** Today a file outside the tab's folder is rejected, and the drop does nothing because the error is only logged. One option is to add the file as a `../` mention relative to the tab's folder, and keep rejecting files outside the window's workspace, with a visible message. Check first that the mention parser and the chat input accept `../` paths, and what the editor commands (Add, Fix, Explain, Improve) do for a file outside the folder. `@` file search would stay limited to the tab's folder.

## Planned

Remaining for phase 1:

- A first run in a live VS Code window, and fixes for what it finds

Phase 2 is git worktrees per tab:

- Open a tab in an existing or new worktree
- Run terminals, diffs, and checkpoints against that worktree
- Load `.evercline/project.json` per worktree
- Show the branch in the tab title, and merge or delete the worktree from the tab

## Where the code is

- **`apps/vscode/src/hosts/vscode/tabSessions.ts`** holds the VS Code side of tabs: the two open commands, the restore after a window reload, and the title-bar buttons. `extension.ts` only calls `registerTabSessions(context)`. New tab commands, including the phase 2 ones, go in this module.
- **`apps/vscode/src/hosts/vscode/__tests__/tabSessions.test.ts`** tests that module with a fake editor and a fake session. It does not show that VS Code calls the restore, or that a tab renders.

## Trying it from source

1. Open the repository in VS Code.
2. In Run and Debug, start one of the **Run Extension** configurations (production, staging, or local).
3. In the Extension Development Host window, open the EverCline sidebar.
4. Click **Open in New Tab** in the sidebar title bar.

Things worth checking on a first run:

- Start a task in the tab and another in the sidebar. Output should not cross between them.
- Switch Plan/Act in the tab. The sidebar's mode should not change.
- Close the tab while the sidebar task is running. The sidebar task should continue.
- Focus the tab and confirm the New Task, History, and Settings buttons appear in its title bar.
- Open a tab, then change the model in the sidebar. The tab should keep the model it opened with. A tab opened after the change should start with the new model.
- Change the model in the tab's settings. The sidebar's model should not change. The tab's settings should show "This tab has its own model settings."
- Click **Use the sidebar's model** in the tab. The tab should show the sidebar's current model. Change the sidebar's model again: the tab should not follow.
- Give a tab its own mode and model, start a task in it, then run **Developer: Reload Window**. The tab should come back with the same mode and model, and with its task waiting to be resumed.
- Reload with a tab that has no task. It should come back empty, with its mode and model.
- Close a tab, then reload. The closed tab should not come back.
- Run **EverCline: Open in New Tab in Folder...** and pick a folder outside the workspace. The tab title should show the folder name, and a task there should list, edit and run commands in that folder.
- In that tab, disable a rule. The same rule list in the sidebar should not change.
- Reload the window. The folder tab should come back in its folder. Delete the folder and reload again: a warning should appear and the tab should come back in the workspace, titled "EverCline".
- Select code in a file in the tab's folder and send it to the folder tab with **Add to EverCline**. The path in the chat input should be relative to the folder, and clicking it should open the file.
- Drop a file from the tab's folder into its chat. It should be added with a path relative to the folder.
- Open a folder tab on a git repository and open its worktrees view. It should list that repository's worktrees, not the window's.
- In a folder tab, run a task that edits a file, then open the changes view and run **Explain Changes**. The comments should appear on the diff.
