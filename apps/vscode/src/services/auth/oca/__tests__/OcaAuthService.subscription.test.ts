import { strict as assert } from "node:assert"
import { EmptyRequest } from "@shared/proto/cline/common"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import { getRequestRegistry } from "@/core/controller/grpc-handler"
import type { Controller } from "@/core/controller/index"
import { OcaAuthService } from "../OcaAuthService"

// The service without its provider and controller: only the subscription bookkeeping is exercised
function createService(getExistingAuthState: sinon.SinonStub) {
	return Object.assign(Object.create(OcaAuthService.prototype), {
		_activeAuthStatusUpdateSubscriptions: new Set(),
		_ocaAuthState: null,
		_authenticated: false,
		requireProvider: () => ({ getExistingAuthState }),
		sendAuthStatusUpdate: sinon.stub().resolves(),
	})
}

describe("OcaAuthService auth status subscription", () => {
	afterEach(() => {
		sinon.restore()
	})

	it("does not stay open when its session is closed while the auth state is being read", async () => {
		const registry = getRequestRegistry()
		const controller = {} as Controller
		let finishRead: (state: unknown) => void = () => {}
		const service = createService(
			sinon.stub().returns(
				new Promise((resolve) => {
					finishRead = resolve
				}),
			),
		)
		// What the gRPC handler does before it calls a streaming handler
		registry.setRequestOwner("oca-closed", controller)
		const subscribing = service.subscribeToAuthStatusUpdate(
			EmptyRequest.create({}),
			sinon.stub().resolves(),
			"oca-closed",
			controller,
		)

		// The session is closed: the request is already registered, so it is cancelled with the session
		assert.equal(registry.cancelRequestsForOwner(controller), 1)
		finishRead({ user: {} })
		await subscribing

		assert.equal(service._activeAuthStatusUpdateSubscriptions.size, 0)
		assert.equal(registry.cancelRequest("oca-closed"), false)
		sinon.assert.notCalled(service.sendAuthStatusUpdate)
	})

	it("is not left registered when the auth state cannot be read", async () => {
		const registry = getRequestRegistry()
		const service = createService(sinon.stub().rejects(new Error("read failed")))

		await assert.rejects(
			service.subscribeToAuthStatusUpdate(EmptyRequest.create({}), sinon.stub().resolves(), "oca-failed", {} as Controller),
			/read failed/,
		)

		assert.equal(service._activeAuthStatusUpdateSubscriptions.size, 0)
		assert.equal(registry.cancelRequest("oca-failed"), false)
	})

	it("is not left open when the auth state cannot be read and it has no request id", async () => {
		const service = createService(sinon.stub().rejects(new Error("read failed")))

		// Without a request id nothing is registered, so only the service itself can remove the subscription
		await assert.rejects(
			service.subscribeToAuthStatusUpdate(EmptyRequest.create({}), sinon.stub().resolves(), undefined, {} as Controller),
			/read failed/,
		)

		assert.equal(service._activeAuthStatusUpdateSubscriptions.size, 0)
		sinon.assert.notCalled(service.sendAuthStatusUpdate)
	})

	it("stays open and sends the auth status when nothing goes wrong", async () => {
		const registry = getRequestRegistry()
		const service = createService(sinon.stub().resolves({ user: {} }))

		await service.subscribeToAuthStatusUpdate(EmptyRequest.create({}), sinon.stub().resolves(), "oca-open", {} as Controller)

		assert.equal(service._activeAuthStatusUpdateSubscriptions.size, 1)
		sinon.assert.calledOnce(service.sendAuthStatusUpdate)
		// Cancelling the request ends the subscription
		assert.equal(registry.cancelRequest("oca-open"), true)
		assert.equal(service._activeAuthStatusUpdateSubscriptions.size, 0)
	})
})
