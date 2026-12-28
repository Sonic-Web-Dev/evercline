import { strict as assert } from "node:assert"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import * as vscode from "vscode"
import * as chatButton from "@/core/controller/ui/subscribeToChatButtonClicked"
import * as historyButton from "@/core/controller/ui/subscribeToHistoryButtonClicked"
import * as settingsButton from "@/core/controller/ui/subscribeToSettingsButtonClicked"
import { WebviewProvider, type WebviewProviderOptions } from "@/core/webview/WebviewProvider"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import * as telemetry from "@/services/telemetry"
import { ShowMessageType } from "@/shared/proto/host/window"
import { TAB_RESTORE_STATE_VERSION } from "@/shared/TabRestoreState"
import { openTabSession, registerTabSessions, restoreTabSession } from "../tabSessions"
import * as providerModule from "../VscodeWebviewProvider"

const { commands, views } = ExtensionRegistryInfo

const context = { extensionUri: { fsPath: "/extension" } } as unknown as vscode.ExtensionContext

// Just enough of an editor tab for a session to be attached to it
interface FakePanel {
	title: string
	iconPath: unknown
	active: boolean
	visible: boolean
	webview: object
	dispose: sinon.SinonSpy
}

function fakePanel(title = "EverCline"): FakePanel {
	return { title, iconPath: undefined, active: true, visible: true, webview: {}, dispose: sinon.spy() }
}

const asPanel = (panel: FakePanel) => panel as unknown as vscode.WebviewPanel

// What the module does with a session, without a Controller behind it
interface FakeProvider {
	context: unknown
	options: WebviewProviderOptions
	sessionId: string
	controller: { restoreTabSession: sinon.SinonStub }
	resolveWebviewPanel: sinon.SinonStub
	dispose: sinon.SinonStub
}

type FailAt = "construct" | "restore" | "attach"

// Replaces the session class. Returns the sessions the module creates, and the error of the step that is made to fail.
function installProviders(failAt?: FailAt) {
	const created: FakeProvider[] = []
	const failure = new Error(`The session failed at: ${failAt}`)
	const failing = () => sinon.stub().rejects(failure)

	class Provider implements FakeProvider {
		readonly sessionId: string
		readonly controller = { restoreTabSession: failAt === "restore" ? failing() : sinon.stub().resolves() }
		readonly resolveWebviewPanel = failAt === "attach" ? failing() : sinon.stub().resolves()
		readonly dispose = sinon.stub().resolves()

		constructor(
			readonly context: unknown,
			readonly options: WebviewProviderOptions,
		) {
			if (failAt === "construct") {
				throw failure
			}
			this.sessionId = options.sessionId ?? "tab-new"
			created.push(this)
		}
	}

	sinon.stub(providerModule, "VscodeWebviewProvider").value(Provider as unknown as typeof providerModule.VscodeWebviewProvider)
	return { created, failure }
}

// The editor creating tabs. Returns the stub and the tabs it created.
function stubPanelCreation() {
	const panels: FakePanel[] = []
	const createWebviewPanel = sinon.stub(vscode.window as any, "createWebviewPanel").callsFake((...args: unknown[]) => {
		const panel = fakePanel(String(args[1]))
		panels.push(panel)
		return panel
	})
	return { createWebviewPanel, panels }
}

type CommandHandler = (...args: unknown[]) => Promise<void>

interface PanelSerializer {
	deserializeWebviewPanel(panel: vscode.WebviewPanel, state: unknown): Promise<void>
}

// Registers the tab sessions with the editor and captures what VS Code would call later
function register() {
	const handlers = new Map<string, CommandHandler>()
	sinon.stub(vscode.commands as any, "registerCommand").callsFake((...args: unknown[]) => {
		handlers.set(String(args[0]), args[1] as CommandHandler)
		return { dispose: () => {} }
	})
	let serializerViewType: string | undefined
	let serializer: PanelSerializer | undefined
	sinon.stub(vscode.window as any, "registerWebviewPanelSerializer").callsFake((...args: unknown[]) => {
		serializerViewType = String(args[0])
		serializer = args[1] as PanelSerializer
		return { dispose: () => {} }
	})

	const disposables = registerTabSessions(context)

	return {
		disposables,
		handlers,
		serializerViewType,
		run: async (command: string) => {
			const handler = handlers.get(command)
			assert.ok(handler, `${command} is not registered`)
			await handler()
		},
		restore: async (panel: FakePanel, state: unknown) => {
			assert.ok(serializer, "no serializer is registered")
			await serializer.deserializeWebviewPanel(asPanel(panel), state)
		},
	}
}

const tempDirs: string[] = []

// A folder that exists, named so that the tab title can be checked
function makeFolder(name = "service-a"): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "evercline-tab-"))
	tempDirs.push(root)
	const folder = path.join(root, name)
	fs.mkdirSync(folder)
	return folder
}

// What a tab's webview saved before the window reloaded
function savedState(extra: { cwd?: unknown } = {}) {
	return {
		version: TAB_RESTORE_STATE_VERSION,
		sessionId: "tab-abc",
		taskId: "task-1",
		overrides: { mode: "plan" },
		...extra,
	}
}

describe("Editor tab sessions in VS Code", () => {
	let showMessage: sinon.SinonStub
	let captureButtonClick: sinon.SinonStub
	let instanceBySessionId: sinon.SinonStub<[sessionId: string], WebviewProvider | undefined>

	beforeEach(() => {
		showMessage = sinon.stub().resolves({})
		sinon.stub(HostProvider, "window").get(() => ({ showMessage }))
		captureButtonClick = sinon.stub()
		sinon.stub(telemetry, "telemetryService").value({ captureButtonClick } as unknown as typeof telemetry.telemetryService)
		// No session is running unless a test says so
		instanceBySessionId = sinon.stub(WebviewProvider, "getInstanceBySessionId").returns(undefined)
	})

	afterEach(() => {
		sinon.restore()
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	})

	describe("opening a tab", () => {
		it("creates a tab of the tab view type and a new tab session in it", async () => {
			const { created } = installProviders()
			const { createWebviewPanel, panels } = stubPanelCreation()

			const provider = await openTabSession(context)

			sinon.assert.calledOnce(createWebviewPanel)
			const [viewType, title, column, options] = createWebviewPanel.firstCall.args
			assert.equal(viewType, views.TabPanel)
			assert.equal(title, "EverCline")
			assert.equal(column, vscode.ViewColumn.Active)
			assert.deepEqual(options, {
				enableScripts: true,
				retainContextWhenHidden: true,
				localResourceRoots: [context.extensionUri],
			})

			assert.equal(created.length, 1)
			assert.equal(provider, created[0])
			assert.equal(created[0].context, context)
			assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: undefined })
			sinon.assert.calledOnceWithExactly(created[0].resolveWebviewPanel, panels[0])
			// Nothing to restore in a new tab
			sinon.assert.notCalled(created[0].controller.restoreTabSession)

			assert.equal(panels[0].title, "EverCline")
			const icon = panels[0].iconPath as { light: { fsPath: string }; dark: { fsPath: string } }
			assert.equal(icon.light.fsPath, "/extension/assets/icons/icon-light.svg")
			assert.equal(icon.dark.fsPath, "/extension/assets/icons/icon-dark.svg")
		})

		it("gives a folder tab its folder and names the tab after it", async () => {
			const { created } = installProviders()
			const { panels } = stubPanelCreation()
			const folder = path.join("/projects", "service-a")

			await openTabSession(context, folder)

			assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: folder })
			assert.equal(panels[0].title, "EverCline: service-a")
		})

		it("closes the tab again when its session cannot be started", async () => {
			const { created, failure } = installProviders("attach")
			const { panels } = stubPanelCreation()

			await assert.rejects(openTabSession(context), (error) => error === failure)

			sinon.assert.calledOnce(created[0].dispose)
			sinon.assert.calledOnce(panels[0].dispose)
		})
	})

	describe("restoring a tab after a window reload", () => {
		it("brings the session back under its saved id and folder, before the webview is attached", async () => {
			const { created } = installProviders()
			const folder = makeFolder("service-a")
			const panel = fakePanel("EverCline: service-a")

			await restoreTabSession(context, asPanel(panel), savedState({ cwd: folder }))

			assert.equal(created.length, 1)
			assert.deepEqual(created[0].options, { kind: "tab", sessionId: "tab-abc", cwd: folder })
			sinon.assert.calledOnce(created[0].controller.restoreTabSession)
			assert.deepEqual(created[0].controller.restoreTabSession.firstCall.args[0], savedState({ cwd: folder }))
			sinon.assert.calledOnceWithExactly(created[0].resolveWebviewPanel, panel)
			// The first state the webview receives has to be the restored one
			sinon.assert.callOrder(created[0].controller.restoreTabSession, created[0].resolveWebviewPanel)
			assert.equal(panel.title, "EverCline: service-a")
			sinon.assert.notCalled(showMessage)
		})

		it("restores a tab that works in the window's workspace without a folder", async () => {
			const { created } = installProviders()
			const panel = fakePanel()

			await restoreTabSession(context, asPanel(panel), savedState())

			assert.deepEqual(created[0].options, { kind: "tab", sessionId: "tab-abc", cwd: undefined })
			sinon.assert.calledOnce(created[0].controller.restoreTabSession)
			assert.equal(panel.title, "EverCline")
		})

		for (const [description, state] of [
			["is missing", undefined],
			["is from another version", { ...savedState(), version: TAB_RESTORE_STATE_VERSION + 1 }],
			["has no usable session id", { ...savedState(), sessionId: "primary" }],
		] as const) {
			it(`starts a new session in the tab when the saved state ${description}`, async () => {
				const { created } = installProviders()
				const panel = fakePanel("EverCline: service-a")

				await restoreTabSession(context, asPanel(panel), state)

				assert.equal(created.length, 1)
				assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: undefined })
				sinon.assert.notCalled(created[0].controller.restoreTabSession)
				sinon.assert.calledOnceWithExactly(created[0].resolveWebviewPanel, panel)
				// The tab came back with the title of a folder it no longer works in
				assert.equal(panel.title, "EverCline")
			})
		}

		it("starts a new session in the tab when the saved session id is already in use", async () => {
			const { created } = installProviders()
			instanceBySessionId.withArgs("tab-abc").returns({} as unknown as WebviewProvider)
			const folder = makeFolder("service-a")
			const panel = fakePanel("EverCline: service-a")

			await restoreTabSession(context, asPanel(panel), savedState({ cwd: folder }))

			assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: undefined })
			sinon.assert.notCalled(created[0].controller.restoreTabSession)
			assert.equal(panel.title, "EverCline")
		})

		it("reopens the tab in the workspace, without its task, when its folder no longer exists", async () => {
			const { created } = installProviders()
			const missing = path.join(makeFolder("service-a"), "deleted")
			const panel = fakePanel("EverCline: deleted")

			await restoreTabSession(context, asPanel(panel), savedState({ cwd: missing }))

			// The tab is still the same session, with its own mode and model settings
			assert.deepEqual(created[0].options, { kind: "tab", sessionId: "tab-abc", cwd: undefined })
			sinon.assert.calledOnce(created[0].controller.restoreTabSession)
			const restored = created[0].controller.restoreTabSession.firstCall.args[0]
			assert.equal(restored.sessionId, "tab-abc")
			assert.deepEqual(restored.overrides, { mode: "plan" })
			// Its task worked on the files of the folder that is gone
			assert.equal(restored.taskId, undefined)
			assert.equal(restored.cwd, undefined)

			sinon.assert.calledOnce(showMessage)
			const [message] = showMessage.firstCall.args
			assert.equal(message.type, ShowMessageType.WARNING)
			assert.ok(message.message.includes(missing))
			assert.equal(panel.title, "EverCline")
		})

		for (const [description, cwd] of [
			["is a relative path", "../other"],
			["is a relative path in the current directory", "."],
			["is not a path", 7],
			["is empty", ""],
			["is null", null],
		] as const) {
			it(`reopens the tab in the workspace, without its task, when its saved folder ${description}`, async () => {
				const { created } = installProviders()
				const panel = fakePanel("EverCline: other")

				await restoreTabSession(context, asPanel(panel), savedState({ cwd }))

				// The tab is still the same session, with its own mode and model settings
				assert.deepEqual(created[0].options, { kind: "tab", sessionId: "tab-abc", cwd: undefined })
				sinon.assert.calledOnce(created[0].controller.restoreTabSession)
				const restored = created[0].controller.restoreTabSession.firstCall.args[0]
				assert.equal(restored.sessionId, "tab-abc")
				assert.deepEqual(restored.overrides, { mode: "plan" })
				// Its task worked on the files of a folder that cannot be restored
				assert.equal(restored.taskId, undefined)
				assert.equal(restored.cwd, undefined)

				sinon.assert.calledOnce(showMessage)
				const [message] = showMessage.firstCall.args
				assert.equal(message.type, ShowMessageType.WARNING)
				assert.ok(message.message.includes("could not be restored"))
				assert.ok(message.message.includes("without its previous task"))
				assert.equal(panel.title, "EverCline")
			})
		}

		it("keeps the task of a tab that never had a folder of its own", async () => {
			const { created } = installProviders()
			const panel = fakePanel()

			// A workspace tab saves no folder. After a round trip through JSON the key is absent.
			await restoreTabSession(context, asPanel(panel), JSON.parse(JSON.stringify(savedState({ cwd: undefined }))))

			const restored = created[0].controller.restoreTabSession.firstCall.args[0]
			assert.equal(restored.taskId, "task-1")
			sinon.assert.notCalled(showMessage)
		})

		it("does not warn about a folder when the saved session id is already in use", async () => {
			const { created } = installProviders()
			instanceBySessionId.withArgs("tab-abc").returns({} as unknown as WebviewProvider)
			const panel = fakePanel("EverCline: other")

			await restoreTabSession(context, asPanel(panel), savedState({ cwd: "../other" }))

			// The tab starts as a new session, so there is no task to leave out
			assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: undefined })
			sinon.assert.notCalled(created[0].controller.restoreTabSession)
			sinon.assert.notCalled(showMessage)
		})

		for (const [failAt, description] of [
			["construct", "cannot be created"],
			["restore", "cannot be restored"],
			["attach", "cannot be attached to the tab"],
		] as const) {
			it(`closes the tab and ends the session when the session ${description}`, async () => {
				const { created, failure } = installProviders(failAt)
				const panel = fakePanel()

				await assert.rejects(restoreTabSession(context, asPanel(panel), savedState()), (error) => error === failure)

				sinon.assert.calledOnce(panel.dispose)
				if (failAt === "construct") {
					assert.equal(created.length, 0)
					return
				}
				sinon.assert.calledOnce(created[0].dispose)
				if (failAt === "restore") {
					sinon.assert.notCalled(created[0].resolveWebviewPanel)
				}
			})
		}
	})

	describe("registration", () => {
		it("registers the tab commands and the restore of tabs, and returns them for disposal", () => {
			const { disposables, handlers, serializerViewType } = register()

			assert.deepEqual(
				[...handlers.keys()].sort(),
				[
					commands.OpenInNewTab,
					commands.OpenInNewTabInFolder,
					commands.TabNewTask,
					commands.TabHistory,
					commands.TabSettings,
				].sort(),
			)
			assert.equal(serializerViewType, views.TabPanel)
			assert.equal(disposables.length, 6)
			for (const disposable of disposables) {
				assert.equal(typeof disposable.dispose, "function")
			}
		})

		it("opens a tab in the window's workspace from the open command", async () => {
			const { created } = installProviders()
			const { panels } = stubPanelCreation()

			await register().run(commands.OpenInNewTab)

			assert.equal(panels.length, 1)
			assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: undefined })
			sinon.assert.calledOnceWithExactly(captureButtonClick, "command_openInNewTab")
			sinon.assert.notCalled(showMessage)
		})

		it("opens a tab in the folder the user picks", async () => {
			const { created } = installProviders()
			const { panels } = stubPanelCreation()
			const folder = path.join("/projects", "service-b")
			const showOpenDialog = sinon.stub(vscode.window as any, "showOpenDialog").resolves([{ fsPath: folder }])

			await register().run(commands.OpenInNewTabInFolder)

			// Only one folder can be picked
			const [dialog] = showOpenDialog.firstCall.args
			assert.equal(dialog.canSelectFolders, true)
			assert.equal(dialog.canSelectFiles, false)
			assert.equal(dialog.canSelectMany, false)

			assert.deepEqual(created[0].options, { kind: "tab", sessionId: undefined, cwd: folder })
			assert.equal(panels[0].title, "EverCline: service-b")
			sinon.assert.calledOnceWithExactly(captureButtonClick, "command_openInNewTabInFolder")
		})

		it("opens nothing when the folder picker is cancelled", async () => {
			const { created } = installProviders()
			const { createWebviewPanel } = stubPanelCreation()
			sinon.stub(vscode.window as any, "showOpenDialog").resolves(undefined)

			await register().run(commands.OpenInNewTabInFolder)

			sinon.assert.notCalled(createWebviewPanel)
			assert.equal(created.length, 0)
			sinon.assert.notCalled(captureButtonClick)
			sinon.assert.notCalled(showMessage)
		})

		for (const command of [commands.OpenInNewTab, commands.OpenInNewTabInFolder]) {
			it(`reports a tab that fails to open instead of throwing (${command})`, async () => {
				installProviders("construct")
				const { panels } = stubPanelCreation()
				sinon.stub(vscode.window as any, "showOpenDialog").resolves([{ fsPath: path.join("/projects", "service-b") }])

				await register().run(command)

				sinon.assert.calledOnceWithExactly(showMessage, {
					type: ShowMessageType.ERROR,
					message: "Failed to open EverCline in a new tab",
				})
				sinon.assert.calledOnce(panels[0].dispose)
				sinon.assert.notCalled(captureButtonClick)
			})
		}

		it("reports a folder picker that fails instead of throwing", async () => {
			installProviders()
			const { createWebviewPanel } = stubPanelCreation()
			sinon.stub(vscode.window as any, "showOpenDialog").rejects(new Error("no dialog"))

			await register().run(commands.OpenInNewTabInFolder)

			sinon.assert.calledOnceWithExactly(showMessage, {
				type: ShowMessageType.ERROR,
				message: "Failed to open EverCline in a new tab",
			})
			sinon.assert.notCalled(createWebviewPanel)
		})

		it("restores a tab when VS Code hands its saved state back", async () => {
			const { created } = installProviders()
			const folder = makeFolder("service-a")
			const panel = fakePanel("EverCline: service-a")

			await register().restore(panel, savedState({ cwd: folder }))

			assert.deepEqual(created[0].options, { kind: "tab", sessionId: "tab-abc", cwd: folder })
			sinon.assert.calledOnceWithExactly(created[0].resolveWebviewPanel, panel)
			sinon.assert.notCalled(showMessage)
		})

		it("reports a tab that fails to restore instead of throwing", async () => {
			installProviders("attach")
			const panel = fakePanel()

			await register().restore(panel, savedState())

			sinon.assert.calledOnceWithExactly(showMessage, {
				type: ShowMessageType.ERROR,
				message: "Failed to restore an EverCline tab",
			})
			sinon.assert.calledOnce(panel.dispose)
		})
	})

	describe("title bar buttons of a tab", () => {
		const fakeController = () => ({ clearTask: sinon.stub().resolves(), postStateToWebview: sinon.stub().resolves() })

		// The sidebar, a tab in the background and, optionally, the tab the user is looking at
		function runningSessions(withActiveTab: boolean) {
			const sidebar = fakeController()
			const background = fakeController()
			const active = fakeController()
			const instances = [
				{ getPanel: () => undefined, controller: sidebar },
				{ getPanel: () => ({ active: false }), controller: background },
				...(withActiveTab ? [{ getPanel: () => ({ active: true }), controller: active }] : []),
			]
			sinon.stub(WebviewProvider, "getAllInstances").returns(instances as unknown as WebviewProvider[])
			return { sidebar, background, active }
		}

		function stubButtonEvents() {
			return {
				chat: sinon.stub(chatButton, "sendChatButtonClickedEvent").resolves(),
				history: sinon.stub(historyButton, "sendHistoryButtonClickedEvent").resolves(),
				settings: sinon.stub(settingsButton, "sendSettingsButtonClickedEvent").resolves(),
			}
		}

		it("starts a new task in the active tab only", async () => {
			const { sidebar, background, active } = runningSessions(true)
			const events = stubButtonEvents()

			await register().run(commands.TabNewTask)

			sinon.assert.calledOnce(active.clearTask)
			sinon.assert.calledOnce(active.postStateToWebview)
			sinon.assert.calledOnceWithExactly(events.chat, active as any)
			sinon.assert.callOrder(active.clearTask, active.postStateToWebview, events.chat)
			for (const other of [sidebar, background]) {
				sinon.assert.notCalled(other.clearTask)
				sinon.assert.notCalled(other.postStateToWebview)
			}
		})

		it("opens history and settings in the active tab only", async () => {
			const { active } = runningSessions(true)
			const events = stubButtonEvents()
			const registered = register()

			await registered.run(commands.TabHistory)
			await registered.run(commands.TabSettings)

			sinon.assert.calledOnceWithExactly(events.history, active as any)
			sinon.assert.calledOnceWithExactly(events.settings, active as any)
			sinon.assert.notCalled(events.chat)
		})

		it("does nothing when no tab is active", async () => {
			const { sidebar, background } = runningSessions(false)
			const events = stubButtonEvents()
			const registered = register()

			await registered.run(commands.TabNewTask)
			await registered.run(commands.TabHistory)
			await registered.run(commands.TabSettings)

			sinon.assert.notCalled(events.chat)
			sinon.assert.notCalled(events.history)
			sinon.assert.notCalled(events.settings)
			for (const other of [sidebar, background]) {
				sinon.assert.notCalled(other.clearTask)
			}
		})
	})
})
