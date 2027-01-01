import { strict as assert } from "node:assert"
import { EmptyRequest } from "@shared/proto/cline/common"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import * as coreApi from "@/core/api"
import * as disk from "@/core/storage/disk"
import { StateManager } from "@/core/storage/StateManager"
import { ClineAccountService } from "@/services/account/ClineAccountService"
import { AuthService } from "@/services/auth/AuthService"
import { OcaAuthService } from "@/services/auth/oca/OcaAuthService"
import { BannerService } from "@/services/banner/BannerService"
import type { ClineExtensionContext } from "@/shared/cline"
import type { ExtensionState } from "@/shared/ExtensionMessage"
import { Session } from "@/shared/services/Session"
import type { StorageContext } from "@/shared/storage/storage-context"
import { Controller } from "../index"
import {
	removeChatButtonClickedSubscriptions,
	sendChatButtonClickedEvent,
	subscribeToChatButtonClicked,
} from "../ui/subscribeToChatButtonClicked"

const managers: StateManager[] = []
const subscribedControllers: Controller[] = []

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

// The controller that owns the process-wide services (the sidebar's, in VS Code)
function createOwner() {
	const mcpHub = { dispose: sinon.stub().resolves() }
	const owner = { authService: {}, ocaAuthService: {}, mcpHub } as unknown as Controller
	return { owner, mcpHub }
}

// The process-wide services a tab session looks up rather than creates. In the extension they
// already exist by the time a tab opens, because the primary session created them.
function installSharedServices() {
	const removeSession = sinon.spy()
	const addSession = sinon.stub().returns(removeSession)
	sinon.stub(BannerService, "get").returns({ addSession } as unknown as BannerService)
	sinon.stub(ClineAccountService, "getInstance").returns({} as ClineAccountService)
	return { addSession, removeSession }
}

function createTabController(owner: Controller, sessionId = "tab-1"): Controller {
	return new Controller({} as ClineExtensionContext, { sessionId, kind: "tab", sharedServicesOwner: owner })
}

async function subscribeToChatButton(controller: Controller) {
	const stream = sinon.stub().resolves()
	await subscribeToChatButtonClicked(controller, EmptyRequest.create({}), stream)
	subscribedControllers.push(controller)
	return stream
}

// A change to inherited settings is announced by a timer, after the code that made it has finished
function afterAnnouncements(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5))
}

// A running task, as far as a handler rebuild is concerned
function attachTask(controller: Controller, ulid: string) {
	const task = { ulid, api: { rebuilt: false } as unknown }
	controller.task = task as unknown as Controller["task"]
	return task
}

describe("Controller sessions", () => {
	afterEach(async () => {
		for (const controller of subscribedControllers.splice(0)) {
			removeChatButtonClickedSubscriptions(controller)
		}
		// Disposal cancels the debounced persistence timer so it cannot fire after the test
		for (const manager of managers.splice(0)) {
			await manager.dispose()
		}
		sinon.restore()
	})

	it("uses the owner's services in a tab session instead of creating or re-binding its own", () => {
		installStateManager()
		const { addSession } = installSharedServices()
		const bindAuth = sinon.stub(AuthService, "getInstance").throws(new Error("auth service must not be re-bound"))
		const bindOcaAuth = sinon.stub(OcaAuthService, "initialize").throws(new Error("OCA auth must not be re-bound"))
		const usageSession = Session.get()
		const { owner } = createOwner()

		const tab = createTabController(owner)

		assert.equal(tab.mcpHub, owner.mcpHub)
		assert.equal(tab.authService, owner.authService)
		assert.equal(tab.ocaAuthService, owner.ocaAuthService)
		assert.equal(tab.sessionId, "tab-1")
		sinon.assert.notCalled(bindAuth)
		sinon.assert.notCalled(bindOcaAuth)
		sinon.assert.calledOnceWithExactly(addSession, tab)
		// Opening a tab must not reset the usage session the sidebar is still reporting into
		assert.equal(Session.get(), usageSession)
	})

	it("refuses a tab session without a session id", () => {
		installStateManager()
		installSharedServices()
		const { owner } = createOwner()

		assert.throws(
			() => new Controller({} as ClineExtensionContext, { kind: "tab", sharedServicesOwner: owner }),
			/requires a sessionId/,
		)
	})

	it("keeps a tab's mode change to that tab", async () => {
		const manager = installStateManager()
		installSharedServices()
		manager.setGlobalState("mode", "plan")
		const { owner } = createOwner()
		const tab = createTabController(owner)
		sinon.stub(tab, "postStateToWebview").resolves()

		await tab.toggleActModeForYoloMode()

		assert.equal(tab.stateManager.getSessionId(), "tab-1")
		assert.equal(tab.stateManager.getGlobalSettingsKey("mode"), "act")
		assert.equal(manager.getGlobalSettingsKey("mode"), "plan")
	})

	it("writes a mode change to global state for a controller that is not a tab", async () => {
		const manager = installStateManager()
		manager.setGlobalState("mode", "plan")
		const standalone = {
			stateManager: manager,
			task: undefined,
			postStateToWebview: async () => undefined,
		} as unknown as Controller

		await Controller.prototype.toggleActModeForYoloMode.call(standalone)

		assert.equal(manager.getGlobalSettingsKey("mode"), "act")
	})

	it("closing a tab removes only that session and leaves the shared services running", async () => {
		const manager = installStateManager()
		const { removeSession } = installSharedServices()
		const { owner, mcpHub } = createOwner()
		const listeners = (manager as any).externalChangeListeners as Set<unknown>
		const listenersBefore = listeners.size
		const sharedSettingsListeners = (manager as any).sharedSettingsChangeListeners as Set<unknown>
		const sharedSettingsListenersBefore = sharedSettingsListeners.size
		const tab = createTabController(owner)
		const tabState = tab.stateManager
		tabState.setScopedSetting("mode", "plan")
		const ownerStream = await subscribeToChatButton(owner)
		const tabStream = await subscribeToChatButton(tab)
		assert.equal(listeners.size, listenersBefore + 1)
		assert.equal(sharedSettingsListeners.size, sharedSettingsListenersBefore + 1)

		await tab.dispose()

		// The MCP hub belongs to the owner and other sessions still use it
		sinon.assert.notCalled(mcpHub.dispose)
		sinon.assert.calledOnce(removeSession)
		assert.equal(listeners.size, listenersBefore)
		assert.equal(sharedSettingsListeners.size, sharedSettingsListenersBefore)

		await sendChatButtonClickedEvent(tab)
		await sendChatButtonClickedEvent(owner)
		sinon.assert.notCalled(tabStream)
		sinon.assert.calledOnce(ownerStream)

		// The tab's settings scope is released, so its overrides are gone
		const reopened = manager.forSession("tab-1", { isolated: true })
		assert.notEqual(reopened, tabState)
		assert.deepEqual(reopened.getScopeOverrides(), {})
	})

	it("leaves open tabs on their own model when the sidebar changes its model, and gives a tab opened later the new one", async () => {
		const manager = installStateManager()
		installSharedServices()
		manager.setGlobalState("mode", "act")
		manager.setGlobalState("actModeApiModelId", "old-model")
		const { owner } = createOwner()
		// Opened while the sidebar used old-model, and never changed in the tab
		const untouched = createTabController(owner, "tab-untouched")
		const changed = createTabController(owner, "tab-changed")
		changed.stateManager.setScopedSettingsBatch({ actModeApiModelId: "tab-model" })
		await afterAnnouncements()
		const untouchedPost = sinon.stub(untouched, "postStateToWebview").resolves()
		const changedPost = sinon.stub(changed, "postStateToWebview").resolves()
		const buildApiHandler = sinon.stub(coreApi, "buildApiHandler").returns({ rebuilt: true } as never)
		const untouchedTask = attachTask(untouched, "ulid-untouched")
		const changedTask = attachTask(changed, "ulid-changed")

		// What the sidebar does when the user picks another model
		manager.setScopedSettingsBatch({ actModeApiModelId: "new-model" })
		await afterAnnouncements()

		// Neither tab is refreshed, and their running tasks keep their handlers
		sinon.assert.notCalled(untouchedPost)
		sinon.assert.notCalled(changedPost)
		sinon.assert.notCalled(buildApiHandler)
		assert.deepEqual(untouchedTask.api, { rebuilt: false })
		assert.deepEqual(changedTask.api, { rebuilt: false })
		assert.equal(untouched.stateManager.getApiConfiguration().actModeApiModelId, "old-model")
		assert.equal(changed.stateManager.getApiConfiguration().actModeApiModelId, "tab-model")
		assert.equal(manager.getApiConfiguration().actModeApiModelId, "new-model")

		// A tab opened now starts with the sidebar's current model
		const later = createTabController(owner, "tab-later")
		assert.equal(later.stateManager.getApiConfiguration().actModeApiModelId, "new-model")
	})

	it("rebuilds the handler of a tab that follows the global mode when that mode changes, and not of a tab with its own mode", async () => {
		const manager = installStateManager()
		installSharedServices()
		manager.setGlobalState("mode", "act")
		const { owner } = createOwner()
		const following = createTabController(owner, "tab-follows")
		const ownMode = createTabController(owner, "tab-own-mode")
		ownMode.stateManager.setScopedSetting("mode", "act")
		sinon.stub(following, "postStateToWebview").resolves()
		const ownModePost = sinon.stub(ownMode, "postStateToWebview").resolves()
		const buildApiHandler = sinon.stub(coreApi, "buildApiHandler").returns({ rebuilt: true } as never)
		attachTask(following, "ulid-follows")
		attachTask(ownMode, "ulid-own-mode")

		// What the sidebar does when the user switches to Plan mode
		manager.setScopedSetting("mode", "plan")
		await afterAnnouncements()

		sinon.assert.calledOnce(buildApiHandler)
		const [configuration, mode] = buildApiHandler.firstCall.args
		assert.equal(configuration.ulid, "ulid-follows")
		assert.equal(mode, "plan")
		sinon.assert.notCalled(ownModePost)
		assert.equal(ownMode.stateManager.getGlobalSettingsKey("mode"), "act")
	})

	it("refreshes the other sessions after one changes a setting they share, without sending its own state twice", async () => {
		installStateManager()
		installSharedServices()
		const { owner } = createOwner()
		const changing = createTabController(owner, "tab-1")
		const other = createTabController(owner, "tab-2")
		const changingState = sinon.stub(changing, "getStateToPostToWebview").resolves({} as ExtensionState)
		const otherState = sinon.stub(other, "getStateToPostToWebview").resolves({} as ExtensionState)
		const buildApiHandler = sinon.stub(coreApi, "buildApiHandler")
		const otherTask = attachTask(other, "ulid-2")

		// What a settings update does: write the shared setting, then send this session's state
		changing.stateManager.setGlobalState("preferredLanguage", "French")
		await changing.postStateToWebview()
		await afterAnnouncements()

		sinon.assert.calledOnce(changingState)
		sinon.assert.calledOnce(otherState)
		// The language does not change which model a task talks to
		sinon.assert.notCalled(buildApiHandler)
		assert.deepEqual(otherTask.api, { rebuilt: false })
	})

	it("closing a controller that owns its services disposes them and removes its subscriptions", async () => {
		const mcpHub = { dispose: sinon.stub().resolves() }
		const standalone = Object.assign(Object.create(Controller.prototype), {
			clearTask: async () => undefined,
			mcpHub,
		}) as Controller
		const stream = await subscribeToChatButton(standalone)

		await standalone.dispose()

		sinon.assert.calledOnce(mcpHub.dispose)
		await sendChatButtonClickedEvent(standalone)
		sinon.assert.notCalled(stream)
	})
})
