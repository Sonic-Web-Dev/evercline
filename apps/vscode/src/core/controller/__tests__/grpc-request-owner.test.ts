import { strict as assert } from "node:assert"
import { serviceHandlers } from "@generated/hosts/vscode/protobus-services"
import type { GrpcRequest } from "@shared/WebviewMessage"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import { getRequestRegistry, handleGrpcRequest, type StreamingResponseHandler } from "../grpc-handler"
import { GrpcRequestRegistry } from "../grpc-request-registry"
import { Controller } from "../index"

const SERVICE_NAME = "cline.RequestOwnerTestService"

// Controllers are only used as identity keys by the registry
function createController(): Controller {
	return {} as Controller
}

function streamingRequest(requestId: string, method: string): GrpcRequest {
	return { service: SERVICE_NAME, method, message: {}, request_id: requestId, is_streaming: true }
}

describe("GrpcRequestRegistry request owners", () => {
	it("cancels only the requests of the given owner", () => {
		const registry = new GrpcRequestRegistry()
		const sidebar = createController()
		const tab = createController()
		const sidebarCleanup = sinon.spy()
		const tabCleanupOne = sinon.spy()
		const tabCleanupTwo = sinon.spy()
		registry.registerRequest("sidebar-1", sidebarCleanup)
		registry.setRequestOwner("sidebar-1", sidebar)
		registry.registerRequest("tab-1", tabCleanupOne)
		registry.setRequestOwner("tab-1", tab)
		registry.registerRequest("tab-2", tabCleanupTwo)
		registry.setRequestOwner("tab-2", tab)

		const cancelled = registry.cancelRequestsForOwner(tab)

		assert.equal(cancelled, 2)
		sinon.assert.calledOnce(tabCleanupOne)
		sinon.assert.calledOnce(tabCleanupTwo)
		sinon.assert.notCalled(sidebarCleanup)
		assert.equal(registry.hasRequest("tab-1"), false)
		assert.equal(registry.hasRequest("tab-2"), false)
		assert.equal(registry.hasRequest("sidebar-1"), true)
	})

	it("leaves requests that have no owner alone", () => {
		const registry = new GrpcRequestRegistry()
		const cleanup = sinon.spy()
		registry.registerRequest("unowned", cleanup)

		const cancelled = registry.cancelRequestsForOwner(createController())

		assert.equal(cancelled, 0)
		sinon.assert.notCalled(cleanup)
		assert.equal(registry.hasRequest("unowned"), true)
	})

	it("does not cancel a request again after it was cancelled on its own", () => {
		const registry = new GrpcRequestRegistry()
		const tab = createController()
		const cleanup = sinon.spy()
		registry.registerRequest("tab-1", cleanup)
		registry.setRequestOwner("tab-1", tab)

		assert.equal(registry.cancelRequest("tab-1"), true)
		const cancelled = registry.cancelRequestsForOwner(tab)

		assert.equal(cancelled, 0)
		sinon.assert.calledOnce(cleanup)
	})

	it("keeps cancelling an owner's requests when one cleanup fails", () => {
		const registry = new GrpcRequestRegistry()
		const tab = createController()
		const failingCleanup = sinon.stub().throws(new Error("cleanup failed"))
		const healthyCleanup = sinon.spy()
		registry.registerRequest("tab-failing", failingCleanup)
		registry.setRequestOwner("tab-failing", tab)
		registry.registerRequest("tab-healthy", healthyCleanup)
		registry.setRequestOwner("tab-healthy", tab)

		const cancelled = registry.cancelRequestsForOwner(tab)

		assert.equal(cancelled, 2)
		sinon.assert.calledOnce(healthyCleanup)
		assert.equal(registry.hasRequest("tab-failing"), false)
		assert.equal(registry.hasRequest("tab-healthy"), false)
	})

	it("forgets an owner that was recorded for a request that never stayed open", () => {
		const registry = new GrpcRequestRegistry()
		const tab = createController()
		registry.setRequestOwner("tab-1", tab)

		registry.clearRequestOwner("tab-1")
		// A later request that reuses the id must not be attributed to the old owner
		const cleanup = sinon.spy()
		registry.registerRequest("tab-1", cleanup)

		assert.equal(registry.cancelRequestsForOwner(tab), 0)
		sinon.assert.notCalled(cleanup)
	})
})

describe("gRPC streaming requests and their session", () => {
	const cleanups = new Map<string, sinon.SinonSpy>()
	const openedRequestIds: string[] = []
	let postMessage: sinon.SinonStub

	// A stream that stays open, as the subscribeTo* handlers do
	async function openStream(
		_controller: Controller,
		_message: unknown,
		responseStream: StreamingResponseHandler<unknown>,
		requestId: string,
	) {
		const cleanup = sinon.spy()
		cleanups.set(requestId, cleanup)
		getRequestRegistry().registerRequest(requestId, cleanup, { type: "test" }, responseStream)
	}

	async function open(controller: Controller, requestId: string, method = "openStream") {
		openedRequestIds.push(requestId)
		await handleGrpcRequest(controller, postMessage, streamingRequest(requestId, method))
	}

	function hasOwner(requestId: string): boolean {
		return (getRequestRegistry() as any).requestOwners.has(requestId)
	}

	beforeEach(() => {
		postMessage = sinon.stub().resolves(true)
		serviceHandlers[SERVICE_NAME] = {
			openStream,
			finishedStream: async () => undefined,
			failingStream: async () => {
				throw new Error("stream failed")
			},
		} as any
	})

	afterEach(() => {
		for (const requestId of openedRequestIds.splice(0)) {
			getRequestRegistry().cancelRequest(requestId)
			getRequestRegistry().clearRequestOwner(requestId)
		}
		cleanups.clear()
		delete serviceHandlers[SERVICE_NAME]
		sinon.restore()
	})

	it("cancels the open streams of the session that started them and no other", async () => {
		const sidebar = createController()
		const tab = createController()
		await open(sidebar, "owner-test-sidebar")
		await open(tab, "owner-test-tab-1")
		await open(tab, "owner-test-tab-2")

		const cancelled = getRequestRegistry().cancelRequestsForOwner(tab)

		assert.equal(cancelled, 2)
		sinon.assert.calledOnce(cleanups.get("owner-test-tab-1")!)
		sinon.assert.calledOnce(cleanups.get("owner-test-tab-2")!)
		sinon.assert.notCalled(cleanups.get("owner-test-sidebar")!)
		assert.equal(getRequestRegistry().hasRequest("owner-test-sidebar"), true)
	})

	it("records no owner for a streaming request that did not stay open", async () => {
		const tab = createController()

		await open(tab, "owner-test-finished", "finishedStream")

		assert.equal(hasOwner("owner-test-finished"), false)
		assert.equal(getRequestRegistry().cancelRequestsForOwner(tab), 0)
	})

	it("records no owner for a streaming request whose handler failed", async () => {
		const tab = createController()

		await open(tab, "owner-test-failing", "failingStream")

		assert.equal(hasOwner("owner-test-failing"), false)
		// The webview is still told about the failure
		const response = postMessage.lastCall.args[0].grpc_response
		assert.equal(response.request_id, "owner-test-failing")
		assert.equal(response.error, "stream failed")
	})

	it("closing a session cancels the streams its webview left open", async () => {
		const mcpHub = { dispose: sinon.stub().resolves() }
		const closing = Object.assign(Object.create(Controller.prototype), {
			clearTask: async () => undefined,
			mcpHub,
		}) as Controller
		const other = createController()
		await open(closing, "owner-test-closing")
		await open(other, "owner-test-other")

		await closing.dispose()

		sinon.assert.calledOnce(cleanups.get("owner-test-closing")!)
		sinon.assert.notCalled(cleanups.get("owner-test-other")!)
		assert.equal(getRequestRegistry().hasRequest("owner-test-closing"), false)
		assert.equal(getRequestRegistry().hasRequest("owner-test-other"), true)
	})
})
