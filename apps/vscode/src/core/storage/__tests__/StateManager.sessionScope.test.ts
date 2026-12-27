import { strict as assert } from "node:assert"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import type { StorageContext } from "@/shared/storage/storage-context"
import * as disk from "../disk"
import { StateManager } from "../StateManager"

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
	sinon.stub(disk, "writeTaskHistoryToState").resolves()
	const writeTaskSettings = sinon.stub(disk, "writeTaskSettingsToStorage").resolves()
	const readTaskSettings = sinon.stub(disk, "readTaskSettingsFromStorage").resolves({} as any)
	managers.push(manager)
	return { manager, writeTaskSettings, readTaskSettings }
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
})
