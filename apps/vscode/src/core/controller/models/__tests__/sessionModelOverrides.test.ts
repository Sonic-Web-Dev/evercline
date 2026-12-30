import { strict as assert } from "node:assert"
import { EmptyRequest } from "@shared/proto/cline/common"
import { UpdateApiConfigurationRequestNew } from "@shared/proto/cline/models"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import { ClineEnv } from "@/config"
import * as coreApi from "@/core/api"
import * as disk from "@/core/storage/disk"
import { StateManager } from "@/core/storage/StateManager"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { ClineAccountService } from "@/services/account/ClineAccountService"
import { BannerService } from "@/services/banner/BannerService"
import type { ClineExtensionContext } from "@/shared/cline"
import type { StorageContext } from "@/shared/storage/storage-context"
import { Controller } from "../../index"
import { resetSessionModelOverrides } from "../resetSessionModelOverrides"
import { setSettingFollowingModel, setSettingsFollowingModel } from "../sessionModelSettings"
import { updateApiConfiguration } from "../updateApiConfiguration"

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

// An editor tab session that borrows its process-wide services, as it does in the extension
function createTabController(sessionId = "tab-1"): Controller {
	const owner = { authService: {}, ocaAuthService: {}, mcpHub: {} } as unknown as Controller
	return new Controller({} as ClineExtensionContext, { sessionId, kind: "tab", sharedServicesOwner: owner })
}

function installSharedServices() {
	sinon.stub(BannerService, "get").returns({
		addSession: () => () => undefined,
		getActiveBanners: () => [],
		getWelcomeBanners: () => [],
	} as unknown as BannerService)
	sinon.stub(ClineAccountService, "getInstance").returns({} as ClineAccountService)
}

// A controller that is not a tab: the sidebar, the CLI and the standalone host all look like this
function createPrimaryController(manager: StateManager) {
	const postStateToWebview = sinon.stub().resolves()
	const controller = { stateManager: manager, task: undefined, postStateToWebview } as unknown as Controller
	return { controller, postStateToWebview }
}

function modelIdRequest(modelId: string) {
	return UpdateApiConfigurationRequestNew.create({
		updates: { options: { planModeApiModelId: modelId } },
		updateMask: ["options.planModeApiModelId"],
	})
}

describe("Session model overrides", () => {
	afterEach(async () => {
		// Disposal cancels the debounced persistence timer so it cannot fire after the test
		for (const manager of managers.splice(0)) {
			await manager.dispose()
		}
		sinon.restore()
	})

	describe("updateApiConfiguration", () => {
		it("keeps a model option changed in a tab to that tab", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("planModeApiModelId", "model-a")
			manager.setGlobalState("actModeApiModelId", "model-a")
			const tab = createTabController()
			const postState = sinon.stub(tab, "postStateToWebview").resolves()

			await updateApiConfiguration(tab, modelIdRequest("model-b"))

			// Plan and Act models are kept in sync unless the user separated them
			assert.deepEqual(tab.stateManager.getScopeOverrides(), {
				planModeApiModelId: "model-b",
				actModeApiModelId: "model-b",
			})
			assert.equal(tab.stateManager.getApiConfiguration().planModeApiModelId, "model-b")
			assert.equal(manager.getGlobalSettingsKey("planModeApiModelId"), "model-a")
			assert.equal(manager.getApiConfiguration().actModeApiModelId, "model-a")
			sinon.assert.calledOnce(postState)
		})

		it("writes a model option to global state for a controller that is not a tab", async () => {
			const manager = installStateManager()
			manager.setGlobalState("planModeApiModelId", "model-a")
			const { controller, postStateToWebview } = createPrimaryController(manager)

			await updateApiConfiguration(controller, modelIdRequest("model-b"))

			assert.equal(manager.getGlobalSettingsKey("planModeApiModelId"), "model-b")
			assert.equal(manager.getGlobalSettingsKey("actModeApiModelId"), "model-b")
			assert.deepEqual(manager.getScopeOverrides(), {})
			sinon.assert.calledOnce(postStateToWebview)
		})

		it("shares a secret changed in a tab with every session", async () => {
			const manager = installStateManager()
			installSharedServices()
			const tab = createTabController()
			sinon.stub(tab, "postStateToWebview").resolves()

			await updateApiConfiguration(
				tab,
				UpdateApiConfigurationRequestNew.create({
					updates: { secrets: { moonshotApiKey: "sk-test" } },
					updateMask: ["secrets.moonshotApiKey"],
				}),
			)

			assert.equal(manager.getSecretKey("moonshotApiKey"), "sk-test")
			assert.deepEqual(tab.stateManager.getScopeOverrides(), {})
		})
	})

	describe("resetSessionModelOverrides", () => {
		it("drops a tab's model overrides, keeps its mode and rebuilds the running task's handler", async () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("mode", "act")
			manager.setGlobalState("actModeApiProvider", "anthropic")
			const tab = createTabController()
			const postState = sinon.stub(tab, "postStateToWebview").resolves()
			tab.stateManager.setScopedSetting("mode", "plan")
			tab.stateManager.setScopedSettingsBatch({
				actModeApiProvider: "openrouter",
				actModeOpenRouterModelId: "some/model",
			})
			const rebuiltHandler = { rebuilt: true }
			const buildApiHandler = sinon.stub(coreApi, "buildApiHandler").returns(rebuiltHandler as never)
			const task = { ulid: "ulid-1", api: { rebuilt: false } }
			tab.task = task as unknown as Controller["task"]

			await resetSessionModelOverrides(tab, EmptyRequest.create({}))

			assert.deepEqual(tab.stateManager.getScopeOverrides(), { mode: "plan" })
			assert.equal(tab.stateManager.getApiConfiguration().actModeApiProvider, "anthropic")
			assert.equal(task.api, rebuiltHandler)
			sinon.assert.calledOnce(buildApiHandler)
			const [configuration, mode] = buildApiHandler.firstCall.args
			assert.equal(configuration.actModeApiProvider, "anthropic")
			assert.equal(configuration.ulid, "ulid-1")
			assert.equal(mode, "plan")
			sinon.assert.calledOnce(postState)
		})

		it("changes nothing for a controller that is not a tab", async () => {
			const manager = installStateManager()
			manager.setGlobalState("actModeApiProvider", "openrouter")
			const { controller, postStateToWebview } = createPrimaryController(manager)
			const buildApiHandler = sinon.stub(coreApi, "buildApiHandler")

			await resetSessionModelOverrides(controller, EmptyRequest.create({}))

			assert.equal(manager.getGlobalSettingsKey("actModeApiProvider"), "openrouter")
			sinon.assert.notCalled(buildApiHandler)
			sinon.assert.calledOnce(postStateToWebview)
		})
	})

	describe("settings that describe the selected model", () => {
		const overriddenModelInfo = { contextWindow: 1000, supportsPromptCache: false }
		const inheritedModelInfo = { contextWindow: 2000, supportsPromptCache: true }

		it("stay in a tab that overrides the model they belong to", () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("actModeOpenRouterModelId", "global/model")
			manager.setGlobalState("actModeOpenRouterModelInfo", inheritedModelInfo)
			const tab = createTabController()
			tab.stateManager.setScopedSettingsBatch({ actModeOpenRouterModelId: "tab/model" })

			setSettingFollowingModel(tab, "actModeOpenRouterModelId", "actModeOpenRouterModelInfo", overriddenModelInfo)

			assert.deepEqual(tab.stateManager.getApiConfiguration().actModeOpenRouterModelInfo, overriddenModelInfo)
			// The global model keeps its own info
			assert.deepEqual(manager.getGlobalSettingsKey("actModeOpenRouterModelInfo"), inheritedModelInfo)
		})

		it("go to global state from a tab that follows the inherited model", () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("actModeOpenRouterModelId", "global/model")
			const tab = createTabController()
			// An override of another setting does not make this model the tab's own
			tab.stateManager.setScopedSetting("mode", "plan")

			setSettingFollowingModel(tab, "actModeOpenRouterModelId", "actModeOpenRouterModelInfo", inheritedModelInfo)

			assert.deepEqual(manager.getGlobalSettingsKey("actModeOpenRouterModelInfo"), inheritedModelInfo)
			assert.deepEqual(tab.stateManager.getScopeOverrides(), { mode: "plan" })
		})

		it("go to global state from a controller that is not a tab", () => {
			const manager = installStateManager()
			const { controller } = createPrimaryController(manager)

			setSettingsFollowingModel(controller, "planModeOcaModelId", {
				planModeOcaModelId: "oca/model",
				planModeOcaReasoningEffort: "high",
			})

			assert.equal(manager.getGlobalSettingsKey("planModeOcaModelId"), "oca/model")
			assert.equal(manager.getGlobalSettingsKey("planModeOcaReasoningEffort"), "high")
			assert.deepEqual(manager.getScopeOverrides(), {})
		})

		it("writes a whole batch to the tab when the tab overrides the model", () => {
			const manager = installStateManager()
			installSharedServices()
			manager.setGlobalState("planModeOcaModelId", "oca/global")
			const tab = createTabController()
			tab.stateManager.setScopedSettingsBatch({ planModeOcaModelId: "oca/tab" })

			setSettingsFollowingModel(tab, "planModeOcaModelId", {
				planModeOcaModelId: "oca/tab",
				planModeOcaReasoningEffort: "high",
			})

			assert.deepEqual(tab.stateManager.getScopeOverrides(), {
				planModeOcaModelId: "oca/tab",
				planModeOcaReasoningEffort: "high",
			})
			assert.equal(manager.getGlobalSettingsKey("planModeOcaModelId"), "oca/global")
			assert.equal(manager.getGlobalSettingsKey("planModeOcaReasoningEffort"), undefined)
		})
	})

	describe("state sent to the webview", () => {
		it("tells a tab that it is a tab and which model settings it overrides", async () => {
			const manager = installStateManager()
			installSharedServices()
			// The state payload also reads the endpoint configuration and the Codex sign-in state,
			// neither of which is set up in a unit test
			sinon.stub(ClineEnv, "config").returns({ environment: "production" } as ReturnType<typeof ClineEnv.config>)
			sinon.stub(openAiCodexOAuthManager, "isAuthenticated").resolves(false)
			manager.setGlobalState("actModeApiProvider", "anthropic")
			const tab = createTabController()
			tab.stateManager.setScopedSetting("mode", "plan")

			const inherited = await tab.getStateToPostToWebview()
			assert.equal(inherited.isTabSession, true)
			// The tab's mode is its own, but it is not a model setting
			assert.deepEqual(inherited.sessionModelOverrideKeys, [])

			tab.stateManager.setScopedSettingsBatch({ actModeApiProvider: "openrouter" })
			const overridden = await tab.getStateToPostToWebview()
			assert.deepEqual(overridden.sessionModelOverrideKeys, ["actModeApiProvider"])
			assert.equal(overridden.apiConfiguration?.actModeApiProvider, "openrouter")
		})
	})
})
