import path from "node:path"
import * as vscode from "vscode"
import { sendChatButtonClickedEvent } from "@/core/controller/ui/subscribeToChatButtonClicked"
import { sendHistoryButtonClickedEvent } from "@/core/controller/ui/subscribeToHistoryButtonClicked"
import { sendSettingsButtonClickedEvent } from "@/core/controller/ui/subscribeToSettingsButtonClicked"
import { WebviewProvider } from "@/core/webview"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import { telemetryService } from "@/services/telemetry"
import { ShowMessageType } from "@/shared/proto/host/window"
import { Logger } from "@/shared/services/Logger"
import { hasSavedCwd, parseTabRestoreState, type TabRestoreState } from "@/shared/TabRestoreState"
import { isDirectory } from "@/utils/fs"
import { VscodeWebviewProvider } from "./VscodeWebviewProvider"

/** Title of a tab whose session works in the window's workspace */
const TAB_TITLE = "EverCline"

/**
 * Registers everything VS Code needs for sessions in editor tabs, next to the sidebar: the
 * commands that open a tab, the restore of tabs after a window reload, and the buttons in a
 * tab's title bar.
 *
 * NOTE: The commands must be in the internal registry (src/registry.ts) and in package.json.
 *
 * @returns The registrations, for the caller to dispose with the extension
 */
export function registerTabSessions(context: vscode.ExtensionContext): vscode.Disposable[] {
	const { commands } = ExtensionRegistryInfo

	// These buttons live in an editor tab's title bar, so they act on the tab that is active
	const activeTabController = () =>
		WebviewProvider.getAllInstances().find((instance) => (instance as VscodeWebviewProvider).getPanel()?.active)?.controller

	return [
		vscode.commands.registerCommand(commands.OpenInNewTab, async () => {
			try {
				await openTabSession(context)
				telemetryService.captureButtonClick("command_openInNewTab")
			} catch (error) {
				Logger.error("Failed to open EverCline in a new tab:", error)
				HostProvider.window.showMessage({
					type: ShowMessageType.ERROR,
					message: "Failed to open EverCline in a new tab",
				})
			}
		}),
		// A tab whose tasks run in a folder the user picks, instead of the window's workspace
		vscode.commands.registerCommand(commands.OpenInNewTabInFolder, async () => {
			try {
				const picked = await vscode.window.showOpenDialog({
					canSelectFolders: true,
					canSelectFiles: false,
					canSelectMany: false,
					defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
					openLabel: "Open EverCline Here",
					title: "Working directory for the new EverCline tab",
				})
				const folder = picked?.[0]
				if (!folder) {
					return
				}
				await openTabSession(context, folder.fsPath)
				telemetryService.captureButtonClick("command_openInNewTabInFolder")
			} catch (error) {
				Logger.error("Failed to open EverCline in a new tab:", error)
				HostProvider.window.showMessage({
					type: ShowMessageType.ERROR,
					message: "Failed to open EverCline in a new tab",
				})
			}
		}),
		// VS Code keeps editor tabs across a window reload and asks for their sessions back here
		vscode.window.registerWebviewPanelSerializer(ExtensionRegistryInfo.views.TabPanel, {
			async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown) {
				try {
					await restoreTabSession(context, panel, state)
				} catch (error) {
					Logger.error("Failed to restore an EverCline tab:", error)
					HostProvider.window.showMessage({
						type: ShowMessageType.ERROR,
						message: "Failed to restore an EverCline tab",
					})
				}
			},
		}),
		vscode.commands.registerCommand(commands.TabNewTask, async () => {
			const controller = activeTabController()
			if (!controller) {
				return
			}
			await controller.clearTask()
			await controller.postStateToWebview()
			await sendChatButtonClickedEvent(controller)
		}),
		vscode.commands.registerCommand(commands.TabHistory, async () => {
			const controller = activeTabController()
			if (controller) {
				await sendHistoryButtonClickedEvent(controller)
			}
		}),
		vscode.commands.registerCommand(commands.TabSettings, async () => {
			const controller = activeTabController()
			if (controller) {
				await sendSettingsButtonClickedEvent(controller)
			}
		}),
	]
}

/**
 * Opens a new session in an editor tab. The tab has its own task, Plan/Act mode and model
 * selection, and shares MCP servers and authentication with the sidebar session.
 *
 * @param cwd Working directory for the tab's tasks. Omitted, the tab works in the window's workspace.
 */
export async function openTabSession(context: vscode.ExtensionContext, cwd?: string): Promise<VscodeWebviewProvider> {
	const panel = vscode.window.createWebviewPanel(ExtensionRegistryInfo.views.TabPanel, TAB_TITLE, vscode.ViewColumn.Active, {
		enableScripts: true,
		// Keep the conversation rendered while another editor tab is in front
		retainContextWhenHidden: true,
		localResourceRoots: [context.extensionUri],
	})
	return attachTabSession(context, panel, undefined, cwd)
}

/**
 * Brings back the session of an editor tab that VS Code kept across a window reload.
 *
 * @param savedState What the tab's webview saved before the reload (see TabRestoreState). When it
 * is missing or not usable, the tab starts as a new session.
 */
export async function restoreTabSession(
	context: vscode.ExtensionContext,
	panel: vscode.WebviewPanel,
	savedState: unknown,
): Promise<void> {
	const saved = parseTabRestoreState(savedState)
	// A session id identifies one tab. If it is somehow already in use, this tab starts as a new session.
	let restore = saved && !WebviewProvider.getInstanceBySessionId(saved.sessionId) ? saved : undefined
	if (!restore) {
		Logger.log("[Cline] No usable saved state for a restored EverCline tab, starting a new session in it")
	}
	if (restore && !restore.cwd && hasSavedCwd(savedState)) {
		// The tab had its own folder, but what was saved for it is not a path that can be restored
		// (a relative path, for example). As with a folder that is gone, the tab's task worked on
		// that folder's files, so the tab comes back in the workspace without the task.
		Logger.warn("[Cline] The saved working directory of a restored EverCline tab is not usable")
		HostProvider.window.showMessage({
			type: ShowMessageType.WARNING,
			message:
				"The folder of an EverCline tab could not be restored. The tab was reopened in the workspace without its previous task.",
		})
		restore = { ...restore, taskId: undefined }
	} else if (restore?.cwd && !(await isDirectory(restore.cwd))) {
		// The tab's task worked in that folder. Reopening it in the workspace would point it at
		// other files, so the tab comes back in the workspace without the task.
		Logger.warn(`[Cline] Working directory ${restore.cwd} of a restored EverCline tab no longer exists`)
		HostProvider.window.showMessage({
			type: ShowMessageType.WARNING,
			message: `The folder of an EverCline tab no longer exists: ${restore.cwd}. The tab was reopened in the workspace without its previous task.`,
		})
		restore = { ...restore, cwd: undefined, taskId: undefined }
	}
	await attachTabSession(context, panel, restore)
}

/**
 * Starts a tab session in an editor tab that already exists.
 *
 * @param restore The tab's saved session, when the tab is being restored after a window reload
 * @param cwd Working directory of a new tab that has its own. A restored tab uses the one it saved.
 */
async function attachTabSession(
	context: vscode.ExtensionContext,
	panel: vscode.WebviewPanel,
	restore?: TabRestoreState,
	cwd?: string,
): Promise<VscodeWebviewProvider> {
	const sessionCwd = restore ? restore.cwd : cwd
	// Tabs on different folders are told apart by the folder name. The title is always set: a
	// restored tab comes back with the title it had, which is wrong when its folder is not kept.
	panel.title = sessionCwd ? `${TAB_TITLE}: ${path.basename(sessionCwd)}` : TAB_TITLE
	panel.iconPath = {
		light: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "icon-light.svg"),
		dark: vscode.Uri.joinPath(context.extensionUri, "assets", "icons", "icon-dark.svg"),
	}

	let provider: VscodeWebviewProvider | undefined
	try {
		provider = new VscodeWebviewProvider(context, { kind: "tab", sessionId: restore?.sessionId, cwd: sessionCwd })
		if (restore) {
			// Before the webview is attached, so the first state it receives is the restored one
			await provider.controller.restoreTabSession(restore)
		}
		await provider.resolveWebviewPanel(panel)
		return provider
	} catch (error) {
		// Do not leave an empty tab, or a half-started session, behind
		await provider?.dispose()
		panel.dispose()
		throw error
	}
}
