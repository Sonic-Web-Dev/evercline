import { strict as assert } from "node:assert"
import * as controllerModule from "@core/controller/index"
import { onDidFocusWebview } from "@core/controller/ui/onDidFocusWebview"
import { EmptyRequest } from "@shared/proto/cline/common"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import type { ClineExtensionContext } from "@/shared/cline"
import { PRIMARY_SESSION_ID, WebviewProvider, type WebviewProviderOptions } from "../WebviewProvider"

class TestWebviewProvider extends WebviewProvider {
	visible = false

	override getWebviewUrl(path: string) {
		return path
	}
	override getCspSource() {
		return ""
	}
	override isVisible() {
		return this.visible
	}
}

type SessionOptions = controllerModule.ControllerSessionOptions

interface FakeController {
	options: SessionOptions
	dispose: sinon.SinonStub
}

// Stands in for the real Controller, which would start MCP, auth and storage
function createFakeController(_context: ClineExtensionContext, options: SessionOptions = {}): FakeController {
	return { options, dispose: sinon.stub().resolves() }
}

// Replace the real Controller so only the registry is exercised
function installFakeController() {
	return sinon.stub(controllerModule, "Controller").callsFake(createFakeController as any)
}

function createProvider(options?: WebviewProviderOptions) {
	return new TestWebviewProvider({} as ClineExtensionContext, options)
}

function controllerOf(provider: WebviewProvider): FakeController {
	return provider.controller as unknown as FakeController
}

describe("WebviewProvider registry", () => {
	afterEach(async () => {
		await WebviewProvider.disposeAllInstances()
		sinon.restore()
	})

	it("has no primary instance until one is created", () => {
		installFakeController()

		assert.throws(() => WebviewProvider.getInstance(), /not initialized/)
		assert.deepEqual(WebviewProvider.getAllInstances(), [])
	})

	it("registers the primary session and gives its controller no services owner", () => {
		installFakeController()

		const primary = createProvider()

		assert.equal(WebviewProvider.getInstance(), primary)
		assert.equal(primary.kind, "primary")
		assert.equal(primary.sessionId, PRIMARY_SESSION_ID)
		assert.deepEqual(controllerOf(primary).options, {
			sessionId: PRIMARY_SESSION_ID,
			kind: "primary",
			sharedServicesOwner: undefined,
		})
	})

	it("refuses a tab session before the primary session exists", () => {
		const controllerStub = installFakeController()

		assert.throws(() => createProvider({ kind: "tab" }), /primary session to be created first/)
		sinon.assert.notCalled(controllerStub)
		assert.deepEqual(WebviewProvider.getAllInstances(), [])
	})

	it("creates a tab session that borrows the primary controller's services", () => {
		installFakeController()
		const primary = createProvider()

		const tab = createProvider({ kind: "tab", sessionId: "tab-restored" })
		const generated = createProvider({ kind: "tab" })

		assert.equal(tab.sessionId, "tab-restored")
		assert.deepEqual(controllerOf(tab).options, {
			sessionId: "tab-restored",
			kind: "tab",
			sharedServicesOwner: primary.controller,
		})
		assert.match(generated.sessionId, /^tab-/)
		assert.notEqual(generated.sessionId, tab.sessionId)
		// A tab never replaces the primary session
		assert.equal(WebviewProvider.getInstance(), primary)
		assert.equal(WebviewProvider.getInstanceBySessionId("tab-restored"), tab)
		assert.equal(WebviewProvider.getInstanceBySessionId("missing"), undefined)
		assert.equal(WebviewProvider.getAllInstances().length, 3)
	})

	it("does not keep a session registered when its controller fails to start", () => {
		const controllerStub = installFakeController()
		const primary = createProvider()
		controllerStub.throws(new Error("controller failed to start"))

		assert.throws(() => createProvider({ kind: "tab", sessionId: "tab-broken" }), /controller failed to start/)

		assert.deepEqual(WebviewProvider.getAllInstances(), [primary])
		assert.equal(WebviewProvider.getInstanceBySessionId("tab-broken"), undefined)
		assert.equal(WebviewProvider.getInstance(), primary)
	})

	it("routes to the last active session and falls back to the primary one", async () => {
		installFakeController()
		const primary = createProvider()
		const tab = createProvider({ kind: "tab" })

		assert.equal(WebviewProvider.getLastActiveInstance(), primary)

		tab.markActive()
		assert.equal(WebviewProvider.getLastActiveInstance(), tab)

		primary.markActive()
		assert.equal(WebviewProvider.getLastActiveInstance(), primary)

		tab.markActive()
		await tab.dispose()
		assert.equal(WebviewProvider.getLastActiveInstance(), primary)

		// A session that is already closed cannot become the active one again
		tab.markActive()
		assert.equal(WebviewProvider.getLastActiveInstance(), primary)
	})

	it("makes the session whose webview gained focus the last active one", async () => {
		installFakeController()
		const primary = createProvider()
		const tab = createProvider({ kind: "tab" })
		tab.markActive()

		// The user clicks into the sidebar, which was visible all along, so the host reports nothing
		await onDidFocusWebview(primary.controller, EmptyRequest.create({}))
		assert.equal(WebviewProvider.getLastActiveInstance(), primary)

		await onDidFocusWebview(tab.controller, EmptyRequest.create({}))
		assert.equal(WebviewProvider.getLastActiveInstance(), tab)

		// A controller that is not hosted in a webview changes nothing
		await onDidFocusWebview({} as controllerModule.Controller, EmptyRequest.create({}))
		assert.equal(WebviewProvider.getLastActiveInstance(), tab)
	})

	it("prefers the last active session among the visible ones", () => {
		installFakeController()
		const primary = createProvider()
		const tab = createProvider({ kind: "tab" })

		assert.equal(WebviewProvider.getVisibleInstance(), undefined)

		primary.visible = true
		tab.visible = true
		assert.equal(WebviewProvider.getVisibleInstance(), primary)

		tab.markActive()
		assert.equal(WebviewProvider.getVisibleInstance(), tab)

		tab.visible = false
		assert.equal(WebviewProvider.getVisibleInstance(), primary)
	})

	it("closing a tab removes only that session", async () => {
		installFakeController()
		const primary = createProvider()
		const tabOne = createProvider({ kind: "tab", sessionId: "tab-1" })
		const tabTwo = createProvider({ kind: "tab", sessionId: "tab-2" })

		await tabOne.dispose()

		sinon.assert.calledOnce(controllerOf(tabOne).dispose)
		sinon.assert.notCalled(controllerOf(primary).dispose)
		sinon.assert.notCalled(controllerOf(tabTwo).dispose)
		assert.deepEqual(WebviewProvider.getAllInstances(), [primary, tabTwo])
		assert.equal(WebviewProvider.getInstance(), primary)
	})

	it("disposes every session even when one of them fails", async () => {
		installFakeController()
		const primary = createProvider()
		const failing = createProvider({ kind: "tab", sessionId: "tab-failing" })
		const healthy = createProvider({ kind: "tab", sessionId: "tab-healthy" })
		controllerOf(failing).dispose.rejects(new Error("dispose failed"))

		await WebviewProvider.disposeAllInstances()

		sinon.assert.calledOnce(controllerOf(primary).dispose)
		sinon.assert.calledOnce(controllerOf(failing).dispose)
		sinon.assert.calledOnce(controllerOf(healthy).dispose)
		assert.deepEqual(WebviewProvider.getAllInstances(), [])
		assert.throws(() => WebviewProvider.getInstance(), /not initialized/)
	})
})
