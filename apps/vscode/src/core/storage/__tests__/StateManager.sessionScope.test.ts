import { strict as assert } from "node:assert"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import type { StorageContext } from "@/shared/storage/storage-context"
import * as disk from "../disk"
import { type SharedSettingsChangeEvent, StateManager } from "../StateManager"

const managers: StateManager[] = []

// A manager that is ready to accept writes, with all disk access stubbed out
function createInitializedManager() {
	const manager = Reflect.construct(StateManager, [
		{
			globalStateBackingStore: { setBatch: sinon.spy() },
			secrets: { setBatch: sinon.spy() },
			workspaceState: { setBatch: sinon.spy() },
		} as unknown as StorageContext,
	]) as StateManager
	Object.assign(manager, { isInitialized: true, globalStateCache: { taskHistory: [] } })
	sinon.stub(disk, "updateTaskHistoryState").callsFake(async (update) => void update([]))
	const writeTaskSettings = sinon.stub(disk, "writeTaskSettingsToStorage").resolves()
	const readTaskSettings = sinon.stub(disk, "readTaskSettingsFromStorage").resolves({} as any)
	managers.push(manager)
	return { manager, writeTaskSettings, readTaskSettings }
}

// A change to inherited settings is announced by a timer, after the code that made it has finished
function afterAnnouncements(): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, 5))
}

describe("StateManager session scopes", () => {
	afterEach(async () => {
		// Disposal cancels the debounced persistence timer so it cannot fire after the test
		for (const manager of managers.splice(0)) {
			await manager.dispose()
		}
		sinon.restore()
	})

	it("returns the same view for the same session and shares global state with it", () => {
		const { manager } = createInitializedManager()
		const tab = manager.forSession("tab-1", { isolated: true })

		assert.equal(manager.forSession("tab-1"), tab)
		assert.equal(tab.getSessionId(), "tab-1")
		assert.equal(manager.getSessionId(), undefined)

		tab.setGlobalState("preferredLanguage", "French")
		assert.equal(manager.getGlobalSettingsKey("preferredLanguage"), "French")
		assert.equal(manager.forSession("tab-2").getGlobalSettingsKey("preferredLanguage"), "French")
	})

	it("keeps task settings separate between sessions running different tasks", async () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("mode", "act")
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		await sidebar.loadTaskSettings("task-a")
		await tab.loadTaskSettings("task-b")
		sidebar.setTaskSettings("task-a", "mode", "plan")

		assert.equal(sidebar.getGlobalSettingsKey("mode"), "plan")
		assert.equal(tab.getGlobalSettingsKey("mode"), "act")
		assert.equal(manager.getGlobalSettingsKey("mode"), "act")
	})

	it("keeps a mode change in an isolated session to that session", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("mode", "act")
		const sidebar = manager.forSession("sidebar")
		const tabOne = manager.forSession("tab-1", { isolated: true })
		const tabTwo = manager.forSession("tab-2", { isolated: true })

		tabOne.setScopedSetting("mode", "plan")

		assert.equal(tabOne.getGlobalSettingsKey("mode"), "plan")
		assert.equal(tabTwo.getGlobalSettingsKey("mode"), "act")
		assert.equal(sidebar.getGlobalSettingsKey("mode"), "act")
		assert.deepEqual(tabOne.getScopeOverrides(), { mode: "plan" })
	})

	it("writes a mode change from a session that is not isolated to global state", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("mode", "act")
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		sidebar.setScopedSetting("mode", "plan")

		assert.equal(manager.getGlobalSettingsKey("mode"), "plan")
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")
		assert.deepEqual(sidebar.getScopeOverrides(), {})
	})

	it("lets a tab's model override outrank the project profile but not remote config", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("planModeApiProvider", "anthropic")
		manager.setGlobalState("actModeApiProvider", "anthropic")
		Object.assign(manager, { projectProfileCache: { model: { planModeApiProvider: "bedrock" } } })
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		// With no override, both sessions follow the project pin
		assert.equal(sidebar.getApiConfiguration().planModeApiProvider, "bedrock")
		assert.equal(tab.getApiConfiguration().planModeApiProvider, "bedrock")

		tab.setApiConfiguration({ planModeApiProvider: "openrouter" })
		assert.equal(tab.getApiConfiguration().planModeApiProvider, "openrouter")
		assert.equal(sidebar.getApiConfiguration().planModeApiProvider, "bedrock")

		Object.assign(manager, { remoteConfigCache: { planModeApiProvider: "litellm" } })
		assert.equal(tab.getApiConfiguration().planModeApiProvider, "litellm")
	})

	it("overrides a project pin one setting at a time", () => {
		const { manager } = createInitializedManager()
		Object.assign(manager, {
			projectProfileCache: {
				model: { planModeApiProvider: "bedrock", planModeApiModelId: "pinned-model", awsRegion: "us-east-1" },
			},
		})
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		tab.setApiConfiguration({ planModeApiModelId: "tab-model" })

		// The tab changed only the model, so the pinned provider and region still apply to it
		const inTab = tab.getApiConfiguration()
		assert.equal(inTab.planModeApiModelId, "tab-model")
		assert.equal(inTab.planModeApiProvider, "bedrock")
		assert.equal(inTab.awsRegion, "us-east-1")
		assert.deepEqual(tab.getScopeOverrides(), { planModeApiModelId: "tab-model" })
		assert.equal(sidebar.getApiConfiguration().planModeApiModelId, "pinned-model")
	})

	it("stores a tab's API configuration as overrides and drops them when set back to the inherited value", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("planModeApiProvider", "anthropic")
		manager.setGlobalState("actModeApiProvider", "anthropic")
		const tab = manager.forSession("tab-1", { isolated: true })

		// A full payload echoes inherited values; only the difference becomes an override
		tab.setApiConfiguration({ planModeApiProvider: "anthropic", actModeApiProvider: "openrouter" })
		assert.deepEqual(tab.getScopeOverrides(), { actModeApiProvider: "openrouter" })
		assert.equal(manager.getGlobalSettingsKey("actModeApiProvider"), "anthropic")

		tab.setApiConfiguration({ actModeApiProvider: "anthropic" })
		assert.deepEqual(tab.getScopeOverrides(), {})
		assert.equal(tab.getApiConfiguration().actModeApiProvider, "anthropic")
	})

	it("shares secrets written from a tab with every session", () => {
		const { manager } = createInitializedManager()
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		tab.setApiConfiguration({ apiKey: "sk-test" })

		assert.equal(sidebar.getApiConfiguration().apiKey, "sk-test")
		assert.equal(manager.getSecretKey("apiKey"), "sk-test")
		assert.deepEqual(tab.getScopeOverrides(), {})
	})

	it("restores overrides for an isolated session and clears them on reset", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("mode", "act")
		manager.setGlobalState("actModeApiProvider", "anthropic")
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		tab.replaceScopeOverrides({ mode: "plan", actModeApiProvider: "openrouter" })
		sidebar.replaceScopeOverrides({ mode: "plan" })
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")
		assert.equal(tab.getApiConfiguration().actModeApiProvider, "openrouter")
		assert.equal(sidebar.getGlobalSettingsKey("mode"), "act")

		tab.clearScopeOverrides(["actModeApiProvider"])
		assert.deepEqual(tab.getScopeOverrides(), { mode: "plan" })

		tab.clearScopeOverrides()
		assert.equal(tab.getGlobalSettingsKey("mode"), "act")
	})

	it("keeps a batch of settings from an isolated session as overrides and writes it to global state otherwise", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("planModeApiModelId", "model-a")
		manager.setGlobalState("actModeApiModelId", "model-a")
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		// Only the value that differs from the inherited one becomes an override
		tab.setScopedSettingsBatch({ planModeApiModelId: "model-b", actModeApiModelId: "model-a" })
		assert.deepEqual(tab.getScopeOverrides(), { planModeApiModelId: "model-b" })
		assert.equal(tab.getApiConfiguration().planModeApiModelId, "model-b")
		assert.equal(manager.getGlobalSettingsKey("planModeApiModelId"), "model-a")
		assert.equal(sidebar.getApiConfiguration().planModeApiModelId, "model-a")

		// Setting the inherited value again removes the override, and so does undefined
		tab.setScopedSettingsBatch({ planModeApiModelId: "model-a" })
		assert.deepEqual(tab.getScopeOverrides(), {})
		tab.setScopedSettingsBatch({ planModeApiModelId: "model-b" })
		tab.setScopedSettingsBatch({ planModeApiModelId: undefined })
		assert.deepEqual(tab.getScopeOverrides(), {})

		// A session that is not isolated writes the batch to global state
		sidebar.setScopedSettingsBatch({ planModeApiModelId: "model-c" })
		assert.equal(manager.getGlobalSettingsKey("planModeApiModelId"), "model-c")
		assert.deepEqual(sidebar.getScopeOverrides(), {})
		assert.equal(tab.getApiConfiguration().planModeApiModelId, "model-c")
	})

	it("clears only the model overrides of a tab and leaves its mode alone", () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("mode", "act")
		manager.setGlobalState("actModeApiProvider", "anthropic")
		const tab = manager.forSession("tab-1", { isolated: true })

		tab.setScopedSetting("mode", "plan")
		tab.setScopedSettingsBatch({ actModeApiProvider: "openrouter", actModeOpenRouterModelId: "some/model" })

		tab.clearScopeOverrides(["actModeApiProvider", "actModeOpenRouterModelId"])

		assert.deepEqual(tab.getScopeOverrides(), { mode: "plan" })
		assert.equal(tab.getApiConfiguration().actModeApiProvider, "anthropic")
	})

	it("persists a session's pending task settings when its task is cleared", async () => {
		const { manager, writeTaskSettings } = createInitializedManager()
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		await sidebar.loadTaskSettings("task-a")
		await tab.loadTaskSettings("task-b")
		sidebar.setTaskSettings("task-a", "mode", "plan")
		tab.setTaskSettings("task-b", "mode", "act")

		await sidebar.clearTaskSettings()

		sinon.assert.calledOnceWithExactly(writeTaskSettings, "task-a", { mode: "plan" })
		assert.equal(sidebar.getGlobalSettingsKey("mode"), undefined)
		// The other session's task is untouched and still pending
		assert.equal(tab.getGlobalSettingsKey("mode"), "act")
		await manager.flushPendingState()
		sinon.assert.calledWithExactly(writeTaskSettings, "task-b", { mode: "act" })
	})

	it("keeps task settings readable while another session still has the same task open", async () => {
		const { manager } = createInitializedManager()
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })

		await sidebar.loadTaskSettings("task-a")
		await tab.loadTaskSettings("task-a")
		sidebar.setTaskSettings("task-a", "mode", "plan")

		await sidebar.clearTaskSettings()
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")

		await manager.disposeSession("tab-1")
		await sidebar.loadTaskSettings("task-a")
		assert.equal(sidebar.getGlobalSettingsKey("mode"), undefined)
	})

	it("keeps a setting another session has not saved yet when the same task is loaded", async () => {
		const { manager, readTaskSettings, writeTaskSettings } = createInitializedManager()
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })
		readTaskSettings.resolves({ mode: "act", preferredLanguage: "French" } as any)

		await sidebar.loadTaskSettings("task-a")
		sidebar.setTaskSettings("task-a", "mode", "plan")
		await tab.loadTaskSettings("task-a")

		// The copy on disk is older than the sidebar's unsaved change
		assert.equal(sidebar.getGlobalSettingsKey("mode"), "plan")
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")
		// Settings with no unsaved change still come from disk
		assert.equal(tab.getGlobalSettingsKey("preferredLanguage"), "French")

		await manager.flushPendingState()
		sinon.assert.calledOnceWithExactly(writeTaskSettings, "task-a", { mode: "plan" })
	})

	it("keeps a setting that was changed and saved while another session was loading the same task", async () => {
		const { manager, readTaskSettings, writeTaskSettings } = createInitializedManager()
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })
		await tab.loadTaskSettings("task-a")

		// The sidebar's read starts before the tab's change, so it returns the older value
		let finishRead: (settings: unknown) => void = () => {}
		readTaskSettings.returns(
			new Promise((resolve) => {
				finishRead = resolve
			}) as any,
		)
		const loading = sidebar.loadTaskSettings("task-a")

		tab.setTaskSettings("task-a", "mode", "plan")
		await manager.flushPendingState()
		sinon.assert.calledOnceWithExactly(writeTaskSettings, "task-a", { mode: "plan" })

		finishRead({ mode: "act", preferredLanguage: "French" })
		await loading

		// The change is no longer pending, but it is still newer than what the read returned
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")
		assert.equal(sidebar.getGlobalSettingsKey("mode"), "plan")
		assert.equal(sidebar.getGlobalSettingsKey("preferredLanguage"), "French")

		// A read that starts after the change is trusted again
		readTaskSettings.resolves({ mode: "act" } as any)
		await sidebar.loadTaskSettings("task-a")
		assert.equal(tab.getGlobalSettingsKey("mode"), "act")
	})

	it("keeps a setting a closing session is still saving when another session loads the same task", async () => {
		const { manager, readTaskSettings, writeTaskSettings } = createInitializedManager()
		const sidebar = manager.forSession("sidebar")
		const tab = manager.forSession("tab-1", { isolated: true })
		await sidebar.loadTaskSettings("task-a")
		sidebar.setTaskSettings("task-a", "mode", "plan")

		// The sidebar's write stays in flight, so the file still has the older value
		let finishWrite: () => void = () => {}
		writeTaskSettings.returns(
			new Promise<void>((resolve) => {
				finishWrite = resolve
			}),
		)
		const clearing = sidebar.clearTaskSettings()
		sinon.assert.calledOnceWithExactly(writeTaskSettings, "task-a", { mode: "plan" })

		readTaskSettings.resolves({ mode: "act", preferredLanguage: "French" } as any)
		await tab.loadTaskSettings("task-a")

		// The change is no longer pending, but the read cannot have seen it yet
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")
		// Settings the sidebar is not saving still come from disk
		assert.equal(tab.getGlobalSettingsKey("preferredLanguage"), "French")

		finishWrite()
		await clearing
		assert.equal(tab.getGlobalSettingsKey("mode"), "plan")

		// A read that starts after the write has finished is trusted again
		readTaskSettings.resolves({ mode: "act" } as any)
		await tab.loadTaskSettings("task-a")
		assert.equal(tab.getGlobalSettingsKey("mode"), "act")
	})

	it("reloads the task settings of every session after the state manager is re-initialized", async () => {
		const { manager, readTaskSettings } = createInitializedManager()
		sinon.stub(StateManager, "initialize").callsFake(async () => {
			Object.assign(manager, { isInitialized: true, globalStateCache: { taskHistory: [], preferredLanguage: "English" } })
			return manager
		})
		readTaskSettings.callsFake(
			async (taskId: string) => ({ preferredLanguage: taskId === "task-a" ? "French" : "German" }) as any,
		)
		const sidebar = manager.forSession("sidebar")
		const tabOne = manager.forSession("tab-1", { isolated: true })
		const tabTwo = manager.forSession("tab-2", { isolated: true })
		await sidebar.loadTaskSettings("task-a")
		await tabOne.loadTaskSettings("task-b")
		await tabTwo.loadTaskSettings("task-b")
		tabOne.setScopedSetting("mode", "plan")
		readTaskSettings.resetHistory()

		await manager.reInitialize()

		// Without the reload every session would read the global value
		assert.equal(sidebar.getGlobalSettingsKey("preferredLanguage"), "French")
		assert.equal(tabOne.getGlobalSettingsKey("preferredLanguage"), "German")
		assert.equal(tabTwo.getGlobalSettingsKey("preferredLanguage"), "German")
		assert.equal(manager.getGlobalSettingsKey("preferredLanguage"), "English")
		// Two sessions share task-b, which is read once
		assert.deepEqual(readTaskSettings.args.map(([taskId]) => taskId).sort(), ["task-a", "task-b"])
		assert.deepEqual(tabOne.getScopeOverrides(), { mode: "plan" })
	})

	it("notifies every registered listener and removes only the caller's on unsubscribe", async () => {
		const { manager } = createInitializedManager()
		const first = sinon.spy()
		const second = sinon.spy()
		const unsubscribeFirst = manager.registerCallbacks({ onSyncExternalChange: first })
		manager.forSession("tab-1").registerCallbacks({ onSyncExternalChange: second })
		const notify = () => Reflect.get(manager, "notifyExternalChange").call(manager) as Promise<void>

		await notify()
		sinon.assert.calledOnce(first)
		sinon.assert.calledOnce(second)

		unsubscribeFirst()
		await notify()
		sinon.assert.calledOnce(first)
		sinon.assert.calledTwice(second)
	})

	it("announces a changed global setting to the sessions that inherit it, and not to one that overrides it", async () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("actModeApiModelId", "old-model")
		manager.forSession("tab-follows", { isolated: true })
		manager.forSession("tab-overrides", { isolated: true }).setScopedSettingsBatch({ actModeApiModelId: "tab-model" })
		await afterAnnouncements()
		const events: SharedSettingsChangeEvent[] = []
		manager.registerCallbacks({ onSharedSettingsChange: (event) => void events.push(event) })
		const versionBefore = manager.getSharedSettingsVersion()

		// What the sidebar does when the user picks another model
		manager.setScopedSettingsBatch({ actModeApiModelId: "new-model" })

		// Announced after the caller has finished, not in the middle of its write
		assert.equal(events.length, 0)
		assert.equal(manager.getSharedSettingsVersion(), versionBefore + 1)
		await afterAnnouncements()
		assert.equal(events.length, 1)
		assert.deepEqual([...events[0].keys], ["actModeApiModelId"])
		assert.equal(events[0].affects(undefined), true)
		assert.equal(events[0].affects("tab-follows"), true)
		assert.equal(events[0].affects("tab-overrides"), false)
		assert.equal(manager.forSession("tab-overrides").getGlobalSettingsKey("actModeApiModelId"), "tab-model")
	})

	it("announces settings written one after the other in one event", async () => {
		const { manager } = createInitializedManager()
		manager.forSession("tab-1", { isolated: true })
		const listener = sinon.spy()
		manager.registerCallbacks({ onSharedSettingsChange: listener })

		manager.setGlobalState("actModeApiModelId", "new-model")
		manager.setGlobalState("preferredLanguage", "French")
		await afterAnnouncements()

		sinon.assert.calledOnce(listener)
		const event = listener.firstCall.args[0] as SharedSettingsChangeEvent
		assert.deepEqual([...event.keys].sort(), ["actModeApiModelId", "preferredLanguage"])
		assert.equal(event.affects("tab-1"), true)
	})

	it("does not announce a write that changes no setting any session inherits", async () => {
		const { manager } = createInitializedManager()
		manager.setGlobalState("actModeApiModelId", "same-model")
		manager.forSession("tab-1", { isolated: true })
		await afterAnnouncements()
		const listener = sinon.spy()
		manager.registerCallbacks({ onSharedSettingsChange: listener })
		const versionBefore = manager.getSharedSettingsVersion()

		// The same value again, and state that is not a setting
		manager.setGlobalState("actModeApiModelId", "same-model")
		manager.setGlobalStateBatch({ actModeApiModelId: "same-model" })
		manager.setGlobalState("welcomeViewCompleted", true)
		// A tab's own choice stays in the tab
		manager.forSession("tab-1").setScopedSettingsBatch({ actModeApiModelId: "tab-model" })
		await afterAnnouncements()

		sinon.assert.notCalled(listener)
		assert.equal(manager.getSharedSettingsVersion(), versionBefore)
	})

	it("does not announce a changed global setting that a project pin outranks in every session", async () => {
		const { manager } = createInitializedManager()
		Object.assign(manager, { projectProfileCache: { model: { actModeApiModelId: "pinned-model" } } })
		manager.forSession("tab-1", { isolated: true })
		const listener = sinon.spy()
		manager.registerCallbacks({ onSharedSettingsChange: listener })

		manager.setGlobalState("actModeApiModelId", "new-model")
		await afterAnnouncements()

		sinon.assert.notCalled(listener)
		assert.equal(manager.forSession("tab-1").getGlobalSettingsKey("actModeApiModelId"), "pinned-model")
	})

	it("announces a provider change that also replaces the remote selection", async () => {
		const { manager } = createInitializedManager()
		// The check of which providers remote config allows reads the shared instance
		sinon.stub(StateManager, "get").returns(manager)
		manager.setGlobalState("planModeApiProvider", "anthropic")
		manager.setRemoteConfigField("planModeApiProvider", "anthropic")
		manager.forSession("tab-follows", { isolated: true })
		await afterAnnouncements()
		const events: SharedSettingsChangeEvent[] = []
		manager.registerCallbacks({ onSharedSettingsChange: (event) => void events.push(event) })

		// The remote selection is replaced before global state is written
		manager.setApiConfiguration({ planModeApiProvider: "openrouter" })
		await afterAnnouncements()

		assert.equal(manager.forSession("tab-follows").getGlobalSettingsKey("planModeApiProvider"), "openrouter")
		assert.equal(events.length, 1)
		assert.equal(events[0].keys.has("planModeApiProvider"), true)
		assert.equal(events[0].affects(undefined), true)
		assert.equal(events[0].affects("tab-follows"), true)
	})

	describe("a session with its own model settings", () => {
		const ownModel = { isolated: true, ownModelSettings: true }

		it("starts with a copy of the inherited model settings and keeps it when they change", async () => {
			const { manager } = createInitializedManager()
			const modelInfo = { contextWindow: 1000, supportsPromptCache: false }
			manager.setGlobalState("actModeApiProvider", "anthropic")
			manager.setGlobalState("actModeApiModelId", "old-model")
			manager.setGlobalState("actModeOpenRouterModelInfo", modelInfo)
			const tab = manager.forSession("tab-1", ownModel)
			await afterAnnouncements()
			const events: SharedSettingsChangeEvent[] = []
			manager.registerCallbacks({ onSharedSettingsChange: (event) => void events.push(event) })

			assert.equal(tab.hasOwnModelSettings(), true)
			assert.equal(manager.hasOwnModelSettings(), false)
			assert.deepEqual(tab.getScopeOverrides(), {
				actModeApiProvider: "anthropic",
				actModeApiModelId: "old-model",
				actModeOpenRouterModelInfo: modelInfo,
			})

			// What the sidebar does when the user picks another model, including a setting that was unset
			manager.setScopedSettingsBatch({ actModeApiModelId: "new-model", awsRegion: "us-east-1" })
			modelInfo.contextWindow = 2000
			await afterAnnouncements()

			const configuration = tab.getApiConfiguration()
			assert.equal(configuration.actModeApiModelId, "old-model")
			assert.equal(configuration.awsRegion, undefined)
			assert.equal(configuration.actModeOpenRouterModelInfo?.contextWindow, 1000)
			assert.equal(manager.getApiConfiguration().actModeApiModelId, "new-model")
			// The change is announced, but not as one that affects the tab
			assert.equal(events.length, 1)
			assert.equal(events[0].affects(undefined), true)
			assert.equal(events[0].affects("tab-1"), false)
			// A session opened now starts with the new model
			assert.equal(manager.forSession("tab-2", ownModel).getApiConfiguration().actModeApiModelId, "new-model")
		})

		it("keeps a model setting that is set to the inherited value", () => {
			const { manager } = createInitializedManager()
			manager.setGlobalState("actModeApiModelId", "model-a")
			manager.setGlobalState("planModeApiModelId", "model-a")
			const tab = manager.forSession("tab-1", ownModel)

			tab.setScopedSettingsBatch({ actModeApiModelId: "model-b" })
			tab.setScopedSettingsBatch({ actModeApiModelId: "model-a" })
			tab.setApiConfiguration({ planModeApiModelId: "model-a" })
			manager.setScopedSettingsBatch({ actModeApiModelId: "model-c", planModeApiModelId: "model-c" })

			assert.equal(tab.getApiConfiguration().actModeApiModelId, "model-a")
			assert.equal(tab.getApiConfiguration().planModeApiModelId, "model-a")
			// A model setting can still be unset
			tab.setScopedSettingsBatch({ actModeApiModelId: undefined })
			assert.equal(tab.getApiConfiguration().actModeApiModelId, undefined)
		})

		it("still inherits settings that are not model settings", () => {
			const { manager } = createInitializedManager()
			manager.setGlobalState("mode", "act")
			const tab = manager.forSession("tab-1", ownModel)

			manager.setGlobalState("preferredLanguage", "French")
			manager.setScopedSetting("mode", "plan")

			assert.equal(tab.getGlobalSettingsKey("preferredLanguage"), "French")
			assert.equal(tab.getGlobalSettingsKey("mode"), "plan")
		})

		it("copies a project pin when it is created and lets remote config outrank its copy", () => {
			const { manager } = createInitializedManager()
			manager.setGlobalState("actModeApiModelId", "global-model")
			Object.assign(manager, { projectProfileCache: { model: { actModeApiModelId: "pinned-model" } } })
			const tab = manager.forSession("tab-1", ownModel)

			Object.assign(manager, { projectProfileCache: { model: { actModeApiModelId: "newer-pin" } } })
			assert.equal(tab.getApiConfiguration().actModeApiModelId, "pinned-model")

			manager.setRemoteConfigField("actModeApiModelId", "remote-model")
			assert.equal(tab.getApiConfiguration().actModeApiModelId, "remote-model")
		})

		it("takes a new copy of the model settings that are cleared and keeps its other overrides", () => {
			const { manager } = createInitializedManager()
			manager.setGlobalState("actModeApiProvider", "anthropic")
			const tab = manager.forSession("tab-1", ownModel)
			tab.setScopedSetting("mode", "plan")
			tab.setScopedSettingsBatch({ actModeApiProvider: "openrouter", actModeOpenRouterModelId: "some/model" })
			manager.setScopedSettingsBatch({ actModeApiProvider: "bedrock" })

			tab.clearScopeOverrides(["actModeApiProvider", "actModeOpenRouterModelId"])
			assert.deepEqual(tab.getScopeOverrides(), { mode: "plan", actModeApiProvider: "bedrock" })

			manager.setScopedSettingsBatch({ actModeApiProvider: "gemini" })
			tab.clearScopeOverrides()
			assert.deepEqual(tab.getScopeOverrides(), { actModeApiProvider: "gemini" })
		})

		it("fills missing model settings on restore unless the restored set is complete", () => {
			const { manager } = createInitializedManager()
			manager.setGlobalState("actModeApiProvider", "anthropic")
			manager.setGlobalState("actModeApiModelId", "global-model")
			const tab = manager.forSession("tab-1", ownModel)

			tab.replaceScopeOverrides({ mode: "plan", actModeApiProvider: "openrouter" })
			assert.deepEqual(tab.getScopeOverrides(), {
				mode: "plan",
				actModeApiProvider: "openrouter",
				actModeApiModelId: "global-model",
			})

			tab.replaceScopeOverrides({ actModeApiProvider: "openrouter" }, true)
			assert.deepEqual(tab.getScopeOverrides(), { actModeApiProvider: "openrouter" })
			assert.equal(tab.getApiConfiguration().actModeApiModelId, undefined)
		})

		it("is not given to a session that is not isolated", () => {
			const { manager } = createInitializedManager()
			manager.setGlobalState("actModeApiModelId", "old-model")
			const sidebar = manager.forSession("sidebar", { ownModelSettings: true })

			manager.setGlobalState("actModeApiModelId", "new-model")

			assert.equal(sidebar.hasOwnModelSettings(), false)
			assert.deepEqual(sidebar.getScopeOverrides(), {})
			assert.equal(sidebar.getApiConfiguration().actModeApiModelId, "new-model")
		})
	})

	it("stops announcing to a listener that unsubscribed, and keeps announcing when a listener fails", async () => {
		const { manager } = createInitializedManager()
		const removed = sinon.spy()
		const failing = sinon.stub().rejects(new Error("listener failed"))
		const remaining = sinon.spy()
		const unsubscribe = manager.registerCallbacks({ onSharedSettingsChange: removed })
		manager.registerCallbacks({ onSharedSettingsChange: failing })
		manager.registerCallbacks({ onSharedSettingsChange: remaining })

		unsubscribe()
		manager.setGlobalState("actModeApiModelId", "new-model")
		await afterAnnouncements()

		sinon.assert.notCalled(removed)
		sinon.assert.calledOnce(failing)
		sinon.assert.calledOnce(remaining)
	})
})
