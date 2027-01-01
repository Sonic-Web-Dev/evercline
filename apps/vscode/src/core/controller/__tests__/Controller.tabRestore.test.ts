import { strict as assert } from "node:assert"
import { EmptyRequest } from "@shared/proto/cline/common"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import { ClineEnv } from "@/config"
import * as disk from "@/core/storage/disk"
import { StateManager } from "@/core/storage/StateManager"
import type { Task } from "@/core/task"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { ClineAccountService } from "@/services/account/ClineAccountService"
import { BannerService } from "@/services/banner/BannerService"
import type { ClineExtensionContext } from "@/shared/cline"
import type { HistoryItem } from "@/shared/HistoryItem"
import type { StorageContext } from "@/shared/storage/storage-context"
import { parseTabRestoreState, TAB_RESTORE_STATE_VERSION } from "@/shared/TabRestoreState"
import { Controller } from "../index"
import { subscribeToState } from "../state/subscribeToState"

const managers: StateManager[] = []

// A state manager that is ready to accept writes, with all disk access stubbed out
function installStateManager(): StateManager {
	const manager = Reflect.construct(StateManager, [
		{
			globalStateBackingStore: { setBatch: sinon.spy() },
			secrets: { setBatch: sinon.spy() },
			workspaceState: { setBatch: sinon.spy() },
		} as unknown as StorageContext,
	]) as StateManager
	Object.assign(manager, { isInitialized: true, globalStateCache: { taskHistory: [] } })
	sinon.stub(disk, "updateTaskHistoryState").callsFake(async (update) => void update([]))
	sinon.stub(disk, "writeTaskSettingsToStorage").resolves()
	sinon.stub(disk, "readTaskSettingsFromStorage").resolves({} as any)
	sinon.stub(StateManager, "get").returns(manager)
	managers.push(manager)
	return manager
}

// The process-wide services a tab session looks up, and what the state payload reads besides settings
function installSharedServices() {
	const banners = {
		addSession: () => () => undefined,
		getActiveBanners: sinon.stub().returns([]),
		getWelcomeBanners: sinon.stub().returns([]),
	}
	sinon.stub(BannerService, "get").returns(banners as unknown as BannerService)
	sinon.stub(ClineAccountService, "getInstance").returns({} as ClineAccountService)
	sinon.stub(ClineEnv, "config").returns({ environment: "production" } as ReturnType<typeof ClineEnv.config>)
	sinon.stub(openAiCodexOAuthManager, "isAuthenticated").resolves(false)
	return { banners }
}

// An editor tab session that borrows its process-wide services, as it does in the extension
function createTabController(sessionId = "tab-1"): Controller {
	const owner = { authService: {}, ocaAuthService: {}, mcpHub: {} } as unknown as Controller
	return new Controller({} as ClineExtensionContext, { sessionId, kind: "tab", sharedServicesOwner: owner })
}

// A controller that is not a tab: the sidebar, the CLI and the standalone host all look like this
function createPrimaryController(manager: StateManager): Controller {
	return Object.assign(Object.create(Controller.prototype), { stateManager: manager }) as Controller
}

// Just enough of a task for the state payload to read
function openTask(controller: Controller, taskId: string) {
	controller.task = {
		taskId,
		taskState: {},
		messageStateHandler: { getClineMessages: () => [] },
	} as unknown as Task
}

function historyItem(id: string): HistoryItem {
	return { id, ts: 1, task: "Fix the build", tokensIn: 0, tokensOut: 0, totalCost: 0 }
}

describe("Restoring an editor tab session", () => {
	afterEach(async () => {
		// Disposal cancels the debounced persistence timer so it cannot fire after the test
		for (const manager of managers.splice(0)) {
			await manager.dispose()
		}
		sinon.restore()
	})

	describe("state sent to the webview", () => {
		it("gives a tab its session id, open task and own settings to save", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("actModeApiProvider", "anthropic")
			const tab = createTabController("tab-1")

			// A tab that was only opened already holds its copy of the sidebar's model settings
			const empty = await tab.getStateToPostToWebview()
			assert.deepEqual(empty.tabRestoreState, {
				version: TAB_RESTORE_STATE_VERSION,
				sessionId: "tab-1",
				taskId: undefined,
				overrides: { actModeApiProvider: "anthropic" },
				modelSettingsComplete: true,
			})

			tab.stateManager.setScopedSetting("mode", "plan")
			tab.stateManager.setScopedSettingsBatch({ actModeApiProvider: "openrouter" })
			openTask(tab, "task-1")

			const inUse = await tab.getStateToPostToWebview()
			assert.deepEqual(inUse.tabRestoreState, {
				version: TAB_RESTORE_STATE_VERSION,
				sessionId: "tab-1",
				taskId: "task-1",
				overrides: { mode: "plan", actModeApiProvider: "openrouter" },
				modelSettingsComplete: true,
			})
		})

		it("sends no state while the session is being closed, so the saved task is not replaced", async () => {
			installStateManager()
			installSharedServices()
			const tab = createTabController("tab-1")
			openTask(tab, "task-1")
			const stream = sinon.stub().resolves()
			await subscribeToState(tab, EmptyRequest.create({}), stream)
			// Closing clears the task, and a state update can still be sent after that
			sinon.stub(tab, "clearTask").callsFake(async () => {
				tab.task = undefined
				await tab.postStateToWebview()
			})

			await tab.dispose()

			// Only the state sent when the webview subscribed reached it
			sinon.assert.calledOnce(stream)
			const lastState = JSON.parse(stream.lastCall.args[0].stateJson)
			assert.equal(lastState.tabRestoreState.taskId, "task-1")
		})

		it("sends each session the banners for its own provider", async () => {
			const manager = installStateManager()
			const { banners } = installSharedServices()
			// A banner service that answers with one banner named after the asking session's provider
			const bannerFor = (prefix: string) => (state: StateManager) => [
				{ id: `${prefix}_${state.getApiConfiguration().actModeApiProvider}`, title: "", description: "", actions: [] },
			]
			banners.getActiveBanners.callsFake(bannerFor("bnr"))
			banners.getWelcomeBanners.callsFake(bannerFor("welcome"))
			manager.setGlobalState("actModeApiProvider", "anthropic")
			const tab = createTabController("tab-1")
			tab.stateManager.setScopedSettingsBatch({ actModeApiProvider: "openrouter" })
			const primary = createPrimaryController(manager)

			const tabState = await tab.getStateToPostToWebview()
			const primaryState = await primary.getStateToPostToWebview()

			assert.deepEqual(
				tabState.banners?.map((banner) => banner.id),
				["bnr_openrouter"],
			)
			assert.deepEqual(
				tabState.welcomeBanners?.map((banner) => banner.id),
				["welcome_openrouter"],
			)
			assert.deepEqual(
				primaryState.banners?.map((banner) => banner.id),
				["bnr_anthropic"],
			)
			assert.deepEqual(
				primaryState.welcomeBanners?.map((banner) => banner.id),
				["welcome_anthropic"],
			)
		})

		it("gives a controller that is not a tab nothing to save", async () => {
			const manager = installStateManager()
			installSharedServices()
			const primary = createPrimaryController(manager)
			openTask(primary, "task-1")

			const state = await primary.getStateToPostToWebview()

			assert.equal(state.tabRestoreState, undefined)
			assert.equal(state.isTabSession, false)
		})
	})

	describe("restoreTabSession", () => {
		it("brings back the tab's own settings and reopens its task from history", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("mode", "act")
			manager.setGlobalState("actModeApiProvider", "anthropic")
			const item = historyItem("task-1")
			manager.setGlobalState("taskHistory", [item])
			const tab = createTabController()
			const initTask = sinon.stub(tab, "initTask").resolves("task-1")

			await tab.restoreTabSession({ taskId: "task-1", overrides: { mode: "plan", actModeApiProvider: "openrouter" } })

			assert.equal(tab.stateManager.getGlobalSettingsKey("mode"), "plan")
			assert.equal(tab.stateManager.getApiConfiguration().actModeApiProvider, "openrouter")
			// The sidebar and other sessions are not affected
			assert.equal(manager.getGlobalSettingsKey("mode"), "act")
			assert.equal(manager.getApiConfiguration().actModeApiProvider, "anthropic")
			// Opened as a task from history, so it waits for the user to resume it
			sinon.assert.calledOnceWithExactly(initTask, undefined, undefined, undefined, item)
		})

		it("keeps the restored tab's model when the sidebar's model changed while the window was closed", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("actModeApiProvider", "anthropic")
			manager.setGlobalState("actModeApiModelId", "sidebar-new-model")
			manager.setGlobalState("awsRegion", "us-east-1")
			const tab = createTabController()

			// Saved by a tab that kept a full copy: it had no region set
			await tab.restoreTabSession({
				taskId: undefined,
				overrides: { actModeApiProvider: "anthropic", actModeApiModelId: "tab-model" },
				modelSettingsComplete: true,
			})

			const configuration = tab.stateManager.getApiConfiguration()
			assert.equal(configuration.actModeApiModelId, "tab-model")
			assert.equal(configuration.awsRegion, undefined)
			assert.deepEqual(tab.stateManager.getScopeOverrides(), {
				actModeApiProvider: "anthropic",
				actModeApiModelId: "tab-model",
			})
		})

		it("fills the model settings missing from state saved by an older version from the sidebar, once", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("actModeApiProvider", "anthropic")
			manager.setGlobalState("actModeApiModelId", "sidebar-model")
			const tab = createTabController()

			// The older version saved only what differed from the sidebar
			await tab.restoreTabSession({ taskId: undefined, overrides: { mode: "plan", actModeApiProvider: "openrouter" } })

			assert.equal(tab.stateManager.getGlobalSettingsKey("mode"), "plan")
			assert.equal(tab.stateManager.getApiConfiguration().actModeApiProvider, "openrouter")
			assert.equal(tab.stateManager.getApiConfiguration().actModeApiModelId, "sidebar-model")

			// From here on the tab no longer follows the sidebar
			manager.setScopedSettingsBatch({ actModeApiModelId: "sidebar-newer-model" })
			assert.equal(tab.stateManager.getApiConfiguration().actModeApiModelId, "sidebar-model")
			const saved = await tab.getStateToPostToWebview()
			assert.equal(saved.tabRestoreState?.modelSettingsComplete, true)
		})

		it("opens no task for a tab that had none", async () => {
			installStateManager()
			installSharedServices()
			const tab = createTabController()
			const initTask = sinon.stub(tab, "initTask").resolves("task-1")

			await tab.restoreTabSession({ taskId: undefined, overrides: { mode: "plan" } })

			assert.equal(tab.stateManager.getGlobalSettingsKey("mode"), "plan")
			sinon.assert.notCalled(initTask)
		})

		it("starts without a task when the tab's task is no longer in history", async () => {
			const manager = installStateManager()
			installSharedServices()
			const other = historyItem("task-2")
			manager.setGlobalState("taskHistory", [other])
			const tab = createTabController()
			const initTask = sinon.stub(tab, "initTask").resolves("task-1")

			await tab.restoreTabSession({ taskId: "task-1", overrides: { mode: "plan" } })

			sinon.assert.notCalled(initTask)
			// The settings are still restored, and history is left as it was
			assert.equal(tab.stateManager.getGlobalSettingsKey("mode"), "plan")
			assert.deepEqual(manager.getGlobalStateKey("taskHistory"), [other])
		})

		it("keeps the tab usable when its task cannot be reopened", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("taskHistory", [historyItem("task-1")])
			const tab = createTabController()
			sinon.stub(tab, "initTask").rejects(new Error("Task locked by instance (other)"))

			await tab.restoreTabSession({ taskId: "task-1", overrides: { mode: "plan" } })

			assert.equal(tab.stateManager.getGlobalSettingsKey("mode"), "plan")
		})

		it("does nothing for a controller that is not a tab", async () => {
			const manager = installStateManager()
			manager.setGlobalState("mode", "act")
			manager.setGlobalState("taskHistory", [historyItem("task-1")])
			const primary = createPrimaryController(manager)
			const initTask = sinon.stub(primary, "initTask").resolves("task-1")

			await primary.restoreTabSession({ taskId: "task-1", overrides: { mode: "plan" } })

			assert.equal(manager.getGlobalSettingsKey("mode"), "act")
			assert.deepEqual(manager.getScopeOverrides(), {})
			sinon.assert.notCalled(initTask)
		})
	})

	it("restores a tab from what its webview saved before the window reloaded", async () => {
		const manager = installStateManager()
		installSharedServices()
		manager.setGlobalState("mode", "act")
		manager.setGlobalState("actModeApiProvider", "anthropic")
		const item = historyItem("task-1")
		manager.setGlobalState("taskHistory", [item])

		// Before the reload: the tab has its own mode and model, and a task open
		const before = createTabController("tab-1")
		before.stateManager.setScopedSetting("mode", "plan")
		before.stateManager.setScopedSettingsBatch({ actModeApiProvider: "openrouter" })
		openTask(before, "task-1")
		const state = await before.getStateToPostToWebview()
		// The webview state is stored as JSON
		const saved = JSON.parse(JSON.stringify(state.tabRestoreState))

		// The reload ends the session; its overrides only survive in what the webview saved
		before.task = undefined
		await before.dispose()
		assert.deepEqual(manager.forSession("tab-1", { isolated: true }).getScopeOverrides(), {})
		await manager.disposeSession("tab-1")

		// After the reload: the extension reads the saved state and restores the session
		const restore = parseTabRestoreState(saved)
		assert.ok(restore)
		const after = createTabController(restore.sessionId)
		const initTask = sinon.stub(after, "initTask").resolves("task-1")
		await after.restoreTabSession(restore)

		assert.equal(after.sessionId, "tab-1")
		assert.equal(after.stateManager.getGlobalSettingsKey("mode"), "plan")
		assert.equal(after.stateManager.getApiConfiguration().actModeApiProvider, "openrouter")
		sinon.assert.calledOnceWithExactly(initTask, undefined, undefined, undefined, item)
		assert.equal(manager.getGlobalSettingsKey("mode"), "act")
	})
})
